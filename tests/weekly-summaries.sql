-- AB#128. Run as owner after migrations 001–013 in a disposable TEST database.
BEGIN;

CREATE TEMP TABLE weekly_test_ids AS
SELECT gen_random_uuid() AS a, gen_random_uuid() AS b, gen_random_uuid() AS c;
GRANT SELECT ON weekly_test_ids TO authenticated;

INSERT INTO auth.users(id, email)
SELECT a, a::text || '@example.test' FROM weekly_test_ids
UNION ALL SELECT b, b::text || '@example.test' FROM weekly_test_ids
UNION ALL SELECT c, c::text || '@example.test' FROM weekly_test_ids;

INSERT INTO public.trips(user_id, start_time, status, trip_score, is_excluded)
SELECT i.a, v.started::timestamptz, 'Completed', v.score, v.excluded
FROM weekly_test_ids i CROSS JOIN (VALUES
    ('2026-11-16T00:00:00-05:00', 80, false),
    ('2026-11-22T23:59:59-05:00', 0, false),
    ('2026-11-18T12:00:00-05:00', 100, true),
    ('2026-11-19T12:00:00-05:00', NULL, false),
    ('2026-11-23T00:00:00-05:00', 100, false),
    ('2026-03-08T23:59:59-04:00', 60, false),
    ('2026-03-09T00:00:00-04:00', 100, false),
    ('2026-11-01T23:59:59-05:00', 70, false),
    ('2026-11-02T00:00:00-05:00', 100, false)
) v(started, score, excluded);

INSERT INTO public.trips(user_id, start_time, status, trip_score)
SELECT b, '2026-11-20T12:00:00-05:00', 'Completed', 20 FROM weekly_test_ids;

SELECT public.generate_weekly_summaries('2026-11-23T06:00:00Z');

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.weekly_summaries
        WHERE driver_id = (SELECT a FROM weekly_test_ids)
            AND week_start = '2026-11-16' AND week_end = '2026-11-22'
            AND average_score = 40 AND trip_count = 2
    ) THEN RAISE EXCEPTION 'TEST: average or week boundaries'; END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.weekly_summaries
        WHERE driver_id = (SELECT b FROM weekly_test_ids)
            AND week_start = '2026-11-16'
            AND average_score = 20 AND trip_count = 1
    ) THEN RAISE EXCEPTION 'TEST: second account average'; END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.weekly_summaries
        WHERE driver_id = (SELECT c FROM weekly_test_ids)
            AND week_start = '2026-11-16'
            AND average_score IS NULL AND trip_count = 0
    ) THEN RAISE EXCEPTION 'TEST: empty week'; END IF;
END $$;

CREATE TEMP TABLE weekly_snapshot AS SELECT * FROM public.weekly_summaries;
SELECT public.generate_weekly_summaries('2026-11-23T06:00:00Z');

DO $$ BEGIN
    IF EXISTS (SELECT * FROM public.weekly_summaries EXCEPT SELECT * FROM weekly_snapshot)
        OR EXISTS (SELECT * FROM weekly_snapshot EXCEPT SELECT * FROM public.weekly_summaries)
    THEN RAISE EXCEPTION 'TEST: retry changed an issued summary'; END IF;
END $$;

SELECT public.generate_weekly_summaries('2026-03-09T06:00:00Z');
SELECT public.generate_weekly_summaries('2026-11-02T06:00:00Z');

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.weekly_summaries
        WHERE driver_id = (SELECT a FROM weekly_test_ids)
            AND week_start = '2026-03-02' AND average_score = 60 AND trip_count = 1)
        OR NOT EXISTS (SELECT 1 FROM public.weekly_summaries
        WHERE driver_id = (SELECT a FROM weekly_test_ids)
            AND week_start = '2026-10-26' AND average_score = 70 AND trip_count = 1)
    THEN RAISE EXCEPTION 'TEST: Ontario daylight saving boundaries'; END IF;
END $$;

CREATE FUNCTION public.reject_weekly_test_insert() RETURNS TRIGGER
LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.driver_id = (SELECT b FROM weekly_test_ids) THEN
        RAISE EXCEPTION 'forced weekly test failure' USING ERRCODE = 'P0128';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER reject_weekly_test_insert BEFORE INSERT ON public.weekly_summaries
FOR EACH ROW EXECUTE FUNCTION public.reject_weekly_test_insert();

DO $$ BEGIN
    BEGIN
        PERFORM public.generate_weekly_summaries('2026-11-30T06:00:00Z');
        RAISE EXCEPTION 'TEST: expected a failed generation';
    EXCEPTION WHEN SQLSTATE 'P0128' THEN NULL;
    END;
    IF EXISTS (SELECT 1 FROM public.weekly_summaries WHERE week_start = '2026-11-23')
    THEN RAISE EXCEPTION 'TEST: partial summaries survived failure'; END IF;
END $$;

DROP TRIGGER reject_weekly_test_insert ON public.weekly_summaries;
DROP FUNCTION public.reject_weekly_test_insert();

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', a)::text, true)
FROM weekly_test_ids;

DO $$ BEGIN
    IF (SELECT count(*) FROM public.weekly_summaries) <> 3
        OR EXISTS (SELECT 1 FROM public.weekly_summaries
            WHERE driver_id <> (SELECT a FROM weekly_test_ids))
    THEN RAISE EXCEPTION 'TEST: account isolation'; END IF;
    BEGIN
        PERFORM public.generate_weekly_summaries();
        RAISE EXCEPTION 'TEST: user could run the scheduled generator';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;

RESET ROLE;
SELECT 'Weekly summary SQL checks passed' AS result;
ROLLBACK;
