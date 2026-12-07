-- 019_score_trip_window.sql: Bug AB#222
-- Run once in the Supabase SQL editor, as owner, after migrations 001–018.
--
-- AB#118 made scoring (src/services/score-ended-trip.ts) score only the
-- samples recorded between the trip's start_time and end_time. This save
-- function still required a decision for every GPS sample of the trip, so
-- any sample outside that window made every save fail with
-- 'Incomplete sample scoring' and left the trip in Processing.
--
-- The function now expects decisions for exactly the samples inside the
-- window, the same set scoring uses. Samples outside it stay stored but
-- get no scoring row. Times are compared at millisecond precision because
-- scoring compares them with JavaScript's Date.parse, which keeps
-- milliseconds only. Nothing else in the function changes, and trips that
-- are already Completed are returned untouched as before.
BEGIN;

CREATE OR REPLACE FUNCTION public.save_trip_band_scoring_result(
    p_trip_id UUID, p_result JSONB, p_config JSONB, p_distance_km NUMERIC
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    trip public.trips;
    window_start TIMESTAMPTZ;
    window_end TIMESTAMPTZ;
    gps_count INTEGER;
    inserted_count INTEGER;
    valid_count INTEGER;
    ignored_count INTEGER;
    duplicate_count INTEGER;
    used_count INTEGER;
    event_count INTEGER;
    scored BOOLEAN;
BEGIN
    SELECT * INTO trip FROM public.trips WHERE trip_id = p_trip_id FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF trip.status = 'Completed' THEN RETURN to_jsonb(trip); END IF;
    IF trip.status <> 'Processing' OR trip.end_time IS NULL THEN RETURN NULL; END IF;
    IF p_result->>'scoringVersion' IS DISTINCT FROM 'road-bands-v2' OR
        coalesce(p_result->>'scoringStatus', '') NOT IN ('Scored','Unscored') THEN
        RAISE EXCEPTION 'Invalid scoring version or status';
    END IF;
    scored := p_result->>'scoringStatus' = 'Scored';
    IF scored IS DISTINCT FROM (p_result->>'score' IS NOT NULL) THEN RAISE EXCEPTION 'Invalid score status'; END IF;
    IF jsonb_typeof(p_config->'bands') IS DISTINCT FROM 'array' OR
        jsonb_typeof(p_result->'quality') IS DISTINCT FROM 'object' OR
        jsonb_typeof(p_result->'sampleDecisions') IS DISTINCT FROM 'array' OR
        jsonb_typeof(p_result->'intervalDecisions') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Missing scoring audit';
    END IF;
    -- AB#222: the same window scoring uses (AB#118).
    window_start := date_trunc('milliseconds', trip.start_time);
    window_end := date_trunc('milliseconds', trip.end_time);
    SELECT count(*) INTO gps_count FROM public.trip_data_points
        WHERE trip_id = p_trip_id AND latitude IS NOT NULL AND longitude IS NOT NULL
            AND date_trunc('milliseconds', recorded_at) BETWEEN window_start AND window_end;
    IF jsonb_array_length(p_result->'sampleDecisions') <> gps_count THEN RAISE EXCEPTION 'Incomplete sample scoring'; END IF;
    INSERT INTO public.trip_scoring_results (trip_id, scoring_version, score, speeding_events, distance_km,
        valid_readings, ignored_readings, duplicate_readings, tolerance_kmh, minimum_distance_km,
        minimum_valid_readings, unscored_reason, scoring_config, quality)
    VALUES (p_trip_id, p_result->>'scoringVersion', (p_result->>'score')::numeric,
        (p_result->>'speedingEvents')::integer, p_distance_km,
        (p_result->>'validReadings')::integer, (p_result->>'ignoredReadings')::integer,
        (p_result->>'duplicateTimestampReadings')::integer, (p_config->>'toleranceKmh')::numeric,
        (p_config->>'minDistanceKm')::numeric, (p_config->>'minValidReadings')::integer,
        p_result->>'reason', p_config, p_result->'quality');
    INSERT INTO public.trip_sample_scoring (sample_id, trip_id, status, speed_limit_kmh_used,
        tolerance_kmh_used, threshold_kmh, used_fallback, is_speeding, starts_event, reading_score)
    SELECT r."sampleId", p_trip_id, r.status, r."speedLimitKmhUsed", r."toleranceKmhUsed",
        r."thresholdKmh", r."usedFallback", r."isSpeeding", r."startsEvent", r."readingScore"
    FROM jsonb_to_recordset(p_result->'sampleDecisions') AS r("sampleId" UUID, status TEXT,
        "speedLimitKmhUsed" NUMERIC, "toleranceKmhUsed" NUMERIC, "thresholdKmh" NUMERIC,
        "usedFallback" BOOLEAN, "isSpeeding" BOOLEAN, "startsEvent" BOOLEAN, "readingScore" NUMERIC)
    JOIN public.trip_data_points d ON d.sample_id = r."sampleId" AND d.trip_id = p_trip_id
        AND d.latitude IS NOT NULL AND d.longitude IS NOT NULL
        AND date_trunc('milliseconds', d.recorded_at) BETWEEN window_start AND window_end;
    GET DIAGNOSTICS inserted_count = ROW_COUNT;
    IF inserted_count <> gps_count THEN RAISE EXCEPTION 'Sample identity mismatch'; END IF;
    SELECT count(*) FILTER (WHERE status IN ('used','excluded','unscored')),
        count(*) FILTER (WHERE status = 'ignored'), count(*) FILTER (WHERE status = 'duplicate'),
        count(*) FILTER (WHERE status = 'used'), count(*) FILTER (WHERE starts_event)
    INTO valid_count, ignored_count, duplicate_count, used_count, event_count
    FROM public.trip_sample_scoring WHERE trip_id = p_trip_id;
    IF valid_count IS DISTINCT FROM (p_result->>'validReadings')::integer OR
        ignored_count IS DISTINCT FROM (p_result->>'ignoredReadings')::integer OR
        duplicate_count IS DISTINCT FROM (p_result->>'duplicateTimestampReadings')::integer OR
        (scored AND (event_count IS DISTINCT FROM (p_result->>'speedingEvents')::integer OR
            used_count IS DISTINCT FROM (p_result->'quality'->>'evaluatedReadings')::integer)) OR
        (NOT scored AND used_count <> 0) OR
        EXISTS (SELECT 1 FROM public.trip_sample_scoring WHERE trip_id = p_trip_id AND (used_fallback OR (status = 'used' AND reading_score IS NULL))) THEN
        RAISE EXCEPTION 'Inconsistent scoring counts';
    END IF;
    INSERT INTO public.trip_interval_scoring (trip_id, start_sample_id, end_sample_id, duration_seconds, score, exclusion_reason)
    SELECT p_trip_id, r."startSampleId", r."endSampleId", r."durationSeconds", r.score, r."exclusionReason"
    FROM jsonb_to_recordset(p_result->'intervalDecisions') AS r("startSampleId" UUID, "endSampleId" UUID,
        "durationSeconds" NUMERIC, score NUMERIC, "exclusionReason" TEXT)
    JOIN public.trip_sample_scoring a ON a.sample_id = r."startSampleId" AND a.trip_id = p_trip_id
    JOIN public.trip_sample_scoring b ON b.sample_id = r."endSampleId" AND b.trip_id = p_trip_id;
    GET DIAGNOSTICS inserted_count = ROW_COUNT;
    IF inserted_count <> jsonb_array_length(p_result->'intervalDecisions') THEN RAISE EXCEPTION 'Interval identity mismatch'; END IF;
    -- Formula, eligibility and quality calculations remain owned by TypeScript.
    UPDATE public.trips SET trip_score = (p_result->>'score')::numeric, status = 'Completed',
        distance_km = coalesce(p_distance_km, distance_km)
    WHERE trip_id = p_trip_id RETURNING * INTO trip;
    RETURN to_jsonb(trip);
END $$;
REVOKE ALL ON FUNCTION public.save_trip_band_scoring_result(UUID, JSONB, JSONB, NUMERIC) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_trip_band_scoring_result(UUID, JSONB, JSONB, NUMERIC) TO service_role;

COMMIT;
