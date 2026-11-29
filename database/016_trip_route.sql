-- 016_trip_route.sql — AB#172
-- Run once in the Supabase SQL editor, as owner, after migrations 001–015.
-- Apply BEFORE deploying the AB#172 backend: the new code calls the
-- six-argument complete_trip_speed_limits defined here. Safe to apply while
-- the previous backend is live: its four-argument call still works (the new
-- arguments default to empty) and its trips are saved without road names.
--
-- Report 6.1.6 (Enrich Trip Data): road name and speed limit per trip
-- segment, plus where each trip started and ended. Both come from the map
-- service in the same enrichment step as the speed limits and are stored in
-- the same transaction. Trips enriched before this migration keep no road
-- names; the route endpoint reports them as unavailable.

BEGIN;

-- 1. One row per road segment a trip's trace was matched to. Samples point
--    at their segment through trip_sample_speed_limits.provider_segment_id.
CREATE TABLE public.geocoded_segments (
    trip_id UUID NOT NULL REFERENCES public.trips(trip_id),
    segment_id TEXT NOT NULL,
    road_name TEXT CHECK (road_name IS NULL OR btrim(road_name) <> ''),
    speed_limit_kmh NUMERIC CHECK (speed_limit_kmh > 0),
    provider TEXT NOT NULL,
    PRIMARY KEY (trip_id, segment_id)
);

-- 2. Start and end place of a trip: road, city and province.
CREATE TABLE public.trip_places (
    trip_id UUID NOT NULL REFERENCES public.trips(trip_id),
    kind TEXT NOT NULL CHECK (kind IN ('start', 'end')),
    road_name TEXT,
    city TEXT,
    province TEXT,
    provider TEXT NOT NULL,
    PRIMARY KEY (trip_id, kind)
);

ALTER TABLE public.geocoded_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trip_places ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.geocoded_segments, public.trip_places FROM anon, authenticated;
GRANT ALL ON public.geocoded_segments, public.trip_places TO service_role;

-- 3. Enrichment save: the 004 body, plus segments and places. The old
--    four-argument version is dropped so the call cannot be ambiguous.
DROP FUNCTION public.complete_trip_speed_limits(UUID, UUID, JSONB, JSONB);

CREATE FUNCTION public.complete_trip_speed_limits(p_trip_id UUID, p_token UUID, p_samples JSONB, p_limits JSONB,
    p_segments JSONB DEFAULT '[]', p_places JSONB DEFAULT '[]')
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE expected_count INTEGER; saved_count INTEGER; source_provider TEXT;
BEGIN
    PERFORM 1 FROM public.trips WHERE trip_id = p_trip_id AND status = 'Processing' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Trip is not processing'; END IF;
    SELECT provider INTO source_provider FROM public.trip_speed_limit_runs
        WHERE trip_id = p_trip_id AND token = p_token AND status = 'fetching' AND lease_until > now() FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Enrichment lease expired'; END IF;
    SELECT count(*) INTO expected_count FROM public.trip_data_points
        WHERE trip_id = p_trip_id AND latitude IS NOT NULL AND longitude IS NOT NULL;
    IF jsonb_array_length(p_samples) <> expected_count OR jsonb_array_length(p_limits) <> expected_count THEN
        RAISE EXCEPTION 'Trace changed or result incomplete';
    END IF;
    SELECT count(*) INTO saved_count FROM jsonb_to_recordset(p_samples)
        AS s("sampleId" UUID, "recordedAt" TIMESTAMPTZ, latitude NUMERIC, longitude NUMERIC)
        JOIN public.trip_data_points d ON d.sample_id = s."sampleId" AND d.trip_id = p_trip_id
        AND d.recorded_at = s."recordedAt" AND d.latitude = s.latitude AND d.longitude = s.longitude;
    IF saved_count <> expected_count THEN RAISE EXCEPTION 'Trace changed'; END IF;
    DELETE FROM public.trip_sample_speed_limits WHERE trip_id = p_trip_id;
    INSERT INTO public.trip_sample_speed_limits (sample_id, trip_id, speed_limit_kmh, lookup_status, provider, fetched_at, provider_segment_id)
    SELECT l."sampleId", p_trip_id, l."speedLimitKmh", l.status, l.provider, l."fetchedAt", l."providerSegmentId"
        FROM jsonb_to_recordset(p_limits) AS l("sampleId" UUID, "speedLimitKmh" NUMERIC, status TEXT,
            provider TEXT, "fetchedAt" TIMESTAMPTZ, "providerSegmentId" TEXT)
        JOIN public.trip_data_points d ON d.sample_id = l."sampleId" AND d.trip_id = p_trip_id
        AND d.latitude IS NOT NULL AND d.longitude IS NOT NULL
        WHERE l.provider = source_provider;
    GET DIAGNOSTICS saved_count = ROW_COUNT;
    IF saved_count <> expected_count THEN RAISE EXCEPTION 'Incomplete enrichment'; END IF;

    -- AB#172: road segments. Every segment a sample refers to must be described.
    -- A caller that sends no segments (the backend before AB#172, which passes
    -- only four arguments) is still accepted: its trip simply has no road names.
    DELETE FROM public.geocoded_segments WHERE trip_id = p_trip_id;
    INSERT INTO public.geocoded_segments (trip_id, segment_id, road_name, speed_limit_kmh, provider)
    SELECT p_trip_id, g."segmentId", g."roadName", g."speedLimitKmh", source_provider
        FROM jsonb_to_recordset(p_segments) AS g("segmentId" TEXT, "roadName" TEXT, "speedLimitKmh" NUMERIC);
    IF jsonb_array_length(p_segments) > 0 AND EXISTS (SELECT 1 FROM public.trip_sample_speed_limits l
        WHERE l.trip_id = p_trip_id AND l.provider_segment_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM public.geocoded_segments g
            WHERE g.trip_id = p_trip_id AND g.segment_id = l.provider_segment_id)) THEN
        RAISE EXCEPTION 'Missing road segment';
    END IF;

    -- AB#172: start and end places; a failed lookup simply has no row.
    DELETE FROM public.trip_places WHERE trip_id = p_trip_id;
    INSERT INTO public.trip_places (trip_id, kind, road_name, city, province, provider)
    SELECT p_trip_id, p.kind, p."roadName", p.city, p.province, source_provider
        FROM jsonb_to_recordset(p_places) AS p(kind TEXT, "roadName" TEXT, city TEXT, province TEXT);

    UPDATE public.trip_speed_limit_runs SET status = 'completed' WHERE trip_id = p_trip_id AND token = p_token;
END $$;
REVOKE ALL ON FUNCTION public.complete_trip_speed_limits(UUID, UUID, JSONB, JSONB, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_trip_speed_limits(UUID, UUID, JSONB, JSONB, JSONB, JSONB) TO service_role;

-- 4. Route read for the trip owner. Hides the table layout from the app and
--    checks ownership itself (scoring tables are closed to `authenticated`).
--    Returns NULL for a missing trip or someone else's trip.
CREATE FUNCTION public.read_trip_route(p_trip_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT jsonb_build_object(
        'trip', jsonb_build_object('tripId', t.trip_id, 'status', t.status, 'score', t.trip_score,
            'startTime', t.start_time, 'endTime', t.end_time),
        'scoringConfig', r.scoring_config,
        'places', (SELECT coalesce(jsonb_agg(jsonb_build_object('kind', p.kind, 'roadName', p.road_name,
                'city', p.city, 'province', p.province)), '[]'::jsonb)
            FROM public.trip_places p WHERE p.trip_id = t.trip_id),
        'samples', (SELECT coalesce(jsonb_agg(jsonb_build_object('sampleId', d.sample_id,
                'recordedAt', d.recorded_at, 'latitude', d.latitude, 'longitude', d.longitude,
                'speedKmh', d.speed_kmh, 'speedLimitKmh', l.speed_limit_kmh, 'roadName', g.road_name,
                'scoringStatus', s.status, 'readingScore', s.reading_score)
                ORDER BY d.recorded_at, d.sample_id), '[]'::jsonb)
            FROM public.trip_data_points d
            LEFT JOIN public.trip_sample_speed_limits l ON l.sample_id = d.sample_id
            LEFT JOIN public.geocoded_segments g ON g.trip_id = d.trip_id AND g.segment_id = l.provider_segment_id
            LEFT JOIN public.trip_sample_scoring s ON s.sample_id = d.sample_id
            WHERE d.trip_id = t.trip_id AND d.latitude IS NOT NULL AND d.longitude IS NOT NULL),
        'intervals', (SELECT coalesce(jsonb_agg(jsonb_build_object('startSampleId', i.start_sample_id,
                'endSampleId', i.end_sample_id, 'durationSeconds', i.duration_seconds, 'score', i.score)), '[]'::jsonb)
            FROM public.trip_interval_scoring i WHERE i.trip_id = t.trip_id))
    FROM public.trips t
    LEFT JOIN public.trip_scoring_results r ON r.trip_id = t.trip_id
    WHERE t.trip_id = p_trip_id AND t.user_id = (SELECT auth.uid());
$$;
REVOKE ALL ON FUNCTION public.read_trip_route(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.read_trip_route(UUID) TO authenticated;

COMMIT;
