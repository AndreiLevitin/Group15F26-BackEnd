-- AB#159. Run as owner in a disposable TEST database after migration 017.
-- Synthetic scoring payloads use the real storage RPC and average triggers.
-- This does not exercise the GPS scorer, HTTP endpoints or phone display.
BEGIN;

CREATE TEMP TABLE proof159_results (
    scenario TEXT PRIMARY KEY,
    previous_average NUMERIC,
    new_average NUMERIC,
    significant_change_alerts INTEGER,
    low_score_alerts INTEGER,
    retry_unchanged BOOLEAN,
    result TEXT
);

SELECT public.configure_score_alerts(30, 10, 70);

CREATE FUNCTION pg_temp.prepare_proof159_trip(owner_id UUID, score NUMERIC)
RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
    trip UUID := gen_random_uuid();
    samples UUID[] := ARRAY[
        gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
        gen_random_uuid(), gen_random_uuid()
    ];
    starts TIMESTAMPTZ := (
        date_trunc('day', statement_timestamp() AT TIME ZONE 'America/Toronto')
        - interval '1 day'
    ) AT TIME ZONE 'America/Toronto';
    decisions JSONB := '[]';
    intervals JSONB := '[]';
    cfg JSONB := jsonb_build_object(
        'minValidReadings', 5, 'minDistanceKm', 0.01,
        'toleranceKmh', 5, 'maxIntervalSeconds', 3, 'minMovingSpeedKmh', 5,
        'bands', jsonb_build_array(
            jsonb_build_object('fromKmh', 0, 'score', score),
            jsonb_build_object('fromKmh', 50, 'score', 0)
        )
    );
    payload JSONB;
    i INTEGER;
BEGIN
    INSERT INTO public.trips(trip_id, user_id, start_time)
    VALUES (trip, owner_id, starts);

    FOR i IN 1..5 LOOP
        INSERT INTO public.trip_data_points(
            sample_id, trip_id, recorded_at,
            speed_kmh, latitude, longitude, acceleration
        ) VALUES (
            samples[i], trip, starts + (i-1)*interval '1 second',
            60, 43 + (i-1)*0.00015, -80, 0
        );

        decisions := decisions || jsonb_build_array(jsonb_build_object(
            'sampleId', samples[i], 'status', 'used',
            'speedLimitKmhUsed', 50, 'toleranceKmhUsed', 5,
            'thresholdKmh', 55, 'usedFallback', false,
            'isSpeeding', true, 'startsEvent', i = 1, 'readingScore', score
        ));

        IF i > 1 THEN
            intervals := intervals || jsonb_build_array(jsonb_build_object(
                'startSampleId', samples[i-1], 'endSampleId', samples[i],
                'durationSeconds', 1, 'score', score, 'exclusionReason', NULL
            ));
        END IF;
    END LOOP;

    UPDATE public.trips
    SET status = 'Processing', end_time = starts + interval '4 seconds'
    WHERE trip_id = trip;

    payload := jsonb_build_object(
        'scoringVersion', 'road-bands-v2', 'scoringStatus', 'Scored',
        'score', score, 'speedingEvents', 1, 'validReadings', 5,
        'ignoredReadings', 0, 'duplicateTimestampReadings', 0,
        'sampleDecisions', decisions, 'intervalDecisions', intervals,
        'quality', jsonb_build_object(
            'evaluatedReadings', 5, 'evaluatedSeconds', 4,
            'validMovingSeconds', 4, 'coveragePercent', 100,
            'unknownLimitSeconds', 0, 'gpsGapSeconds', 0,
            'stationarySeconds', 0, 'invalidEndpointSeconds', 0,
            'weightedScore', score * 4,
            'timeByScore', jsonb_build_array(
                jsonb_build_object('score', score, 'seconds', 4)
            )
        )
    );

    RETURN jsonb_build_object(
        'tripId', trip, 'payload', payload, 'config', cfg
    );
END $$;

DO $$
DECLARE
    item RECORD;
    owner_id UUID;
    first_trip JSONB;
    next_trip JSONB;
    saved JSONB;
    observed_change INTEGER;
    observed_low INTEGER;
    before_retry JSONB;
    after_retry JSONB;
BEGIN
    FOR item IN SELECT * FROM (VALUES
        ('unchanged',              80, 80, 0, 0),
        ('below_change_threshold', 80, 79, 0, 0),
        ('exactly_ten_percent',    80, 72, 0, 0),
        ('change_only',            80, 71, 1, 0),
        ('exactly_low_floor',      71, 70, 0, 0),
        ('low_score_only',         70, 69, 0, 1),
        ('both_triggers',          80, 60, 1, 1),
        ('increase',               80, 90, 1, 0)
    ) cases(scenario, old_average, new_average, expected_change, expected_low)
    LOOP
        owner_id := gen_random_uuid();
        INSERT INTO auth.users(id, email)
        VALUES (owner_id, owner_id::text || '@example.test');

        first_trip := pg_temp.prepare_proof159_trip(owner_id, item.old_average);
        PERFORM public.save_trip_band_scoring_result(
            (first_trip->>'tripId')::uuid,
            first_trip->'payload', first_trip->'config', 0.0667
        );

        IF NOT EXISTS (
            SELECT 1 FROM public.score_alert_states
            WHERE driver_id = owner_id
                AND average_score = item.old_average AND trip_count = 1
        ) OR EXISTS (
            SELECT 1 FROM public.driver_score_alerts WHERE driver_id = owner_id
        ) THEN
            RAISE EXCEPTION 'TEST: incorrect baseline for %', item.scenario;
        END IF;

        -- Two equal-weight trip scores give the desired new average.
        next_trip := pg_temp.prepare_proof159_trip(
            owner_id, 2 * item.new_average - item.old_average
        );
        saved := public.save_trip_band_scoring_result(
            (next_trip->>'tripId')::uuid,
            next_trip->'payload', next_trip->'config', 0.0667
        );

        IF saved->>'status' IS DISTINCT FROM 'Completed'
            OR (saved->>'trip_score')::numeric IS DISTINCT FROM
                2 * item.new_average - item.old_average THEN
            RAISE EXCEPTION 'TEST: scoring save failed for %', item.scenario;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM public.score_averages
            WHERE driver_id = owner_id AND period_type = 'last_30_days'
                AND average_score = item.new_average AND trip_count = 2
        ) OR NOT EXISTS (
            SELECT 1 FROM public.score_alert_states
            WHERE driver_id = owner_id
                AND average_score = item.new_average AND trip_count = 2
        ) THEN
            RAISE EXCEPTION 'TEST: average was not stored for %', item.scenario;
        END IF;

        SELECT count(*) FILTER (WHERE kind = 'significant_change'),
               count(*) FILTER (WHERE kind = 'low_score')
        INTO observed_change, observed_low
        FROM public.driver_score_alerts WHERE driver_id = owner_id;

        IF observed_change <> item.expected_change
            OR observed_low <> item.expected_low
            OR EXISTS (
                SELECT 1 FROM public.driver_score_alerts
                WHERE driver_id = owner_id AND (
                    previous_score IS DISTINCT FROM item.old_average
                    OR current_score IS DISTINCT FROM item.new_average
                    OR window_days <> 30
                    OR change_threshold_percent <> 10
                    OR low_score_floor <> 70
                    OR change_percent IS DISTINCT FROM
                        (item.new_average - item.old_average)::numeric
                            * 100 / item.old_average
                )
            ) THEN
            RAISE EXCEPTION 'TEST: incorrect alerts for %', item.scenario;
        END IF;

        SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.alert_id), '[]')
        INTO before_retry
        FROM public.driver_score_alerts a WHERE driver_id = owner_id;

        PERFORM public.save_trip_band_scoring_result(
            (next_trip->>'tripId')::uuid,
            next_trip->'payload', next_trip->'config', 0.0667
        );
        PERFORM public.recompute_score_averages(owner_id);
        PERFORM public.recompute_score_averages(owner_id);

        SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.alert_id), '[]')
        INTO after_retry
        FROM public.driver_score_alerts a WHERE driver_id = owner_id;

        IF before_retry IS DISTINCT FROM after_retry THEN
            RAISE EXCEPTION 'TEST: retry changed notifications for %', item.scenario;
        END IF;

        INSERT INTO proof159_results VALUES (
            item.scenario, item.old_average, item.new_average,
            observed_change, observed_low, true, 'passed'
        );
    END LOOP;
END $$;

SELECT * FROM proof159_results ORDER BY scenario;
ROLLBACK;
