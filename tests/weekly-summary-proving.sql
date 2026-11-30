-- AB#130. Run as owner after migrations 001–014 in a disposable TEST database.
-- Uses stored averages and the real weekly generator.
BEGIN;

CREATE TEMP TABLE weekly_proof_ids AS
SELECT gen_random_uuid() AS driver, gen_random_uuid() AS other_driver;

INSERT INTO auth.users (id, email)
SELECT driver, driver::text || '@example.test' FROM weekly_proof_ids
UNION ALL
SELECT other_driver, other_driver::text || '@example.test' FROM weekly_proof_ids;

INSERT INTO public.trips (user_id, start_time, status, trip_score, is_excluded)
SELECT i.driver, v.started::timestamptz, 'Completed', v.score, v.excluded
FROM weekly_proof_ids i CROSS JOIN (VALUES
    ('2026-11-15T23:59:59-05:00', 100, false),
    ('2026-11-16T00:00:00-05:00', 80, false),
    ('2026-11-22T23:59:59-05:00', 0, false),
    ('2026-11-18T12:00:00-05:00', 100, true),
    ('2026-11-19T12:00:00-05:00', NULL, false)
) v(started, score, excluded);

INSERT INTO public.trips (user_id, start_time, status, trip_score)
SELECT other_driver, '2026-11-20T12:00:00-05:00', 'Completed', 20
FROM weekly_proof_ids;

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.score_averages
        WHERE driver_id = (SELECT driver FROM weekly_proof_ids)
            AND period_type = 'week'
            AND period_start = '2026-11-16T00:00:00-05:00'::timestamptz
            AND trip_count = 2 AND average_score = 40
    ) THEN RAISE EXCEPTION 'TEST: stored weekly average is not 40 from 2 trips'; END IF;
END $$;

SELECT public.generate_weekly_summaries('2026-11-23T06:00:00Z');
SELECT public.generate_weekly_summaries('2026-11-30T06:00:00Z');

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.weekly_summaries
        WHERE driver_id = (SELECT driver FROM weekly_proof_ids)
            AND week_start = '2026-11-16' AND week_end = '2026-11-22'
            AND trip_count = 2 AND average_score = 40
    ) THEN RAISE EXCEPTION 'TEST: week with trips has incorrect summary'; END IF;

    IF EXISTS (
        SELECT 1 FROM public.trips
        WHERE user_id = (SELECT driver FROM weekly_proof_ids)
            AND start_time >= '2026-11-23T00:00:00-05:00'::timestamptz
            AND start_time < '2026-11-30T00:00:00-05:00'::timestamptz
    ) THEN RAISE EXCEPTION 'TEST: empty week unexpectedly has trips'; END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.weekly_summaries
        WHERE driver_id = (SELECT driver FROM weekly_proof_ids)
            AND week_start = '2026-11-23' AND week_end = '2026-11-29'
            AND trip_count = 0 AND average_score IS NULL
    ) THEN RAISE EXCEPTION 'TEST: empty week did not produce a summary'; END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.weekly_summaries
        WHERE driver_id = (SELECT other_driver FROM weekly_proof_ids)
            AND week_start = '2026-11-16' AND trip_count = 1 AND average_score = 20
    ) THEN RAISE EXCEPTION 'TEST: accounts were mixed together'; END IF;
END $$;

CREATE TEMP TABLE weekly_proof_before_retry AS
SELECT s.* FROM public.weekly_summaries s
WHERE driver_id IN (
    SELECT driver FROM weekly_proof_ids
    UNION ALL SELECT other_driver FROM weekly_proof_ids
);

SELECT public.generate_weekly_summaries('2026-11-23T06:00:00Z');
SELECT public.generate_weekly_summaries('2026-11-30T06:00:00Z');

DO $$ BEGIN
    IF EXISTS (
        SELECT s.* FROM public.weekly_summaries s
        WHERE driver_id IN (
            SELECT driver FROM weekly_proof_ids
            UNION ALL SELECT other_driver FROM weekly_proof_ids
        )
        EXCEPT SELECT * FROM weekly_proof_before_retry
    ) OR EXISTS (
        SELECT * FROM weekly_proof_before_retry
        EXCEPT SELECT s.* FROM public.weekly_summaries s
        WHERE driver_id IN (
            SELECT driver FROM weekly_proof_ids
            UNION ALL SELECT other_driver FROM weekly_proof_ids
        )
    ) THEN RAISE EXCEPTION 'TEST: retry changed or duplicated a summary'; END IF;
END $$;

SELECT
    CASE week_start
        WHEN '2026-11-16'::date THEN 'week_with_trips'
        ELSE 'empty_week'
    END AS scenario,
    week_start, week_end, trip_count, average_score,
    'passed' AS result
FROM public.weekly_summaries
WHERE driver_id = (SELECT driver FROM weekly_proof_ids)
    AND week_start IN ('2026-11-16', '2026-11-23')
ORDER BY week_start;

ROLLBACK;
