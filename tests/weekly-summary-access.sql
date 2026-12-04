-- AB#129. Run as owner after migrations 001–014 in a TEST database.
BEGIN;

CREATE TEMP TABLE summary_access_ids AS
SELECT gen_random_uuid() AS a, gen_random_uuid() AS b, gen_random_uuid() AS staff;
GRANT SELECT ON summary_access_ids TO authenticated;

INSERT INTO auth.users (id)
SELECT a FROM summary_access_ids UNION ALL
SELECT b FROM summary_access_ids UNION ALL
SELECT staff FROM summary_access_ids;

INSERT INTO public.company_staff (user_id)
SELECT staff FROM summary_access_ids;

INSERT INTO public.weekly_summaries
    (driver_id, week_start, week_end, average_score, trip_count)
SELECT a, '2026-11-16'::date, '2026-11-22'::date, 0, 1 FROM summary_access_ids
UNION ALL
SELECT b, '2026-11-16'::date, '2026-11-22'::date, NULL, 0 FROM summary_access_ids;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', a)::text, true)
FROM summary_access_ids;

DO $$ BEGIN
    IF public.is_company_staff() THEN
        RAISE EXCEPTION 'TEST: driver treated as staff';
    END IF;
    IF (SELECT count(*) FROM public.weekly_summaries
        WHERE driver_id IN (
            SELECT a FROM summary_access_ids UNION ALL SELECT b FROM summary_access_ids
        )) <> 1
        OR EXISTS (SELECT 1 FROM public.weekly_summaries
            WHERE driver_id = (SELECT b FROM summary_access_ids))
    THEN RAISE EXCEPTION 'TEST: driver isolation failed'; END IF;

    BEGIN
        INSERT INTO public.company_staff (user_id) SELECT a FROM summary_access_ids;
        RAISE EXCEPTION 'TEST: driver granted themselves staff access';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;

    BEGIN
        UPDATE public.weekly_summaries SET trip_count = 99
        WHERE driver_id = (SELECT a FROM summary_access_ids);
        RAISE EXCEPTION 'TEST: driver could change a summary';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;

SELECT set_config('request.jwt.claims', jsonb_build_object('sub', staff)::text, true)
FROM summary_access_ids;

DO $$ BEGIN
    IF NOT public.is_company_staff() THEN
        RAISE EXCEPTION 'TEST: staff not recognized';
    END IF;
    IF (SELECT count(*) FROM public.weekly_summaries
        WHERE driver_id IN (
            SELECT a FROM summary_access_ids UNION ALL SELECT b FROM summary_access_ids
        )) <> 2
    THEN RAISE EXCEPTION 'TEST: staff cannot read both drivers'; END IF;

    BEGIN
        DELETE FROM public.weekly_summaries
        WHERE driver_id = (SELECT b FROM summary_access_ids);
        RAISE EXCEPTION 'TEST: staff could delete a summary';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;

RESET ROLE;
DELETE FROM public.company_staff
WHERE user_id = (SELECT staff FROM summary_access_ids);

SET LOCAL ROLE authenticated;
DO $$ BEGIN
    IF public.is_company_staff() OR EXISTS (
        SELECT 1 FROM public.weekly_summaries
        WHERE driver_id IN (
            SELECT a FROM summary_access_ids UNION ALL SELECT b FROM summary_access_ids
        )
    ) THEN RAISE EXCEPTION 'TEST: removed staff retained access'; END IF;
END $$;

RESET ROLE;
DO $$ BEGIN
    IF has_table_privilege('anon', 'public.weekly_summaries', 'SELECT')
        OR has_function_privilege('anon', 'public.is_company_staff()', 'EXECUTE')
    THEN RAISE EXCEPTION 'TEST: anonymous access allowed'; END IF;
END $$;

SELECT 'Weekly summary access checks passed' AS result;
ROLLBACK;
