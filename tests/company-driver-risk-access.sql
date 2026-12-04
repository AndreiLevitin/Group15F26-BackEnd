-- AB#123. Run as owner after migrations 001–018, with stop-on-error on.
-- Everything is rolled back, so it leaves no rows behind.
-- Checks the database side of the company view: staff get every driver's
-- weekly averages and name through company_driver_risk_data() and nothing
-- more; drivers and anonymous callers get nothing from it, and the tables'
-- own access rules are unchanged.
BEGIN;

CREATE TEMP TABLE risk_ids AS
SELECT gen_random_uuid() AS a, gen_random_uuid() AS b, gen_random_uuid() AS staff;
GRANT SELECT ON risk_ids TO authenticated;

INSERT INTO auth.users (id, email)
SELECT a, a::text || '@example.test' FROM risk_ids UNION ALL
SELECT b, b::text || '@example.test' FROM risk_ids UNION ALL
SELECT staff, staff::text || '@example.test' FROM risk_ids;

INSERT INTO public.company_staff (user_id) SELECT staff FROM risk_ids;

INSERT INTO public.drivers (user_id, name, email, licence_no)
SELECT a, 'Driver A', 'a@example.test', 'A-SECRET' FROM risk_ids UNION ALL
SELECT b, 'Driver B', 'b@example.test', 'B-SECRET' FROM risk_ids;

-- The AB#93 trigger stores the weekly (and daily, monthly...) averages.
-- One insert per driver: no UNION, so each time is typed by its column.
INSERT INTO public.trips (user_id, start_time, status, trip_score)
SELECT a, timestamptz '2026-11-16 12:00:00-05', 'Completed', 90 FROM risk_ids;
INSERT INTO public.trips (user_id, start_time, status, trip_score)
SELECT b, timestamptz '2026-11-17 12:00:00-05', 'Completed', 60 FROM risk_ids;

-- Driver A
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', a)::text, true) FROM risk_ids;

DO $$ BEGIN
    BEGIN
        PERFORM public.company_driver_risk_data();
        RAISE EXCEPTION 'TEST: a driver read the company view';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;

    IF EXISTS (SELECT 1 FROM public.score_averages WHERE driver_id = (SELECT b FROM risk_ids))
        OR EXISTS (SELECT 1 FROM public.drivers WHERE user_id = (SELECT b FROM risk_ids))
    THEN RAISE EXCEPTION 'TEST: driver can read another driver'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.score_averages WHERE driver_id = (SELECT a FROM risk_ids))
    THEN RAISE EXCEPTION 'TEST: driver lost their own averages'; END IF;
END $$;

-- Staff
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', staff)::text, true) FROM risk_ids;

DO $$
DECLARE
    data JSONB := public.company_driver_risk_data();
    one JSONB := public.company_driver_risk_data(NULL, (SELECT b FROM risk_ids));
    ids UUID[] := ARRAY[(SELECT a FROM risk_ids), (SELECT b FROM risk_ids)];
BEGIN
    IF (SELECT count(*) FROM jsonb_array_elements(data->'weeks') w
        WHERE (w->>'driver_id')::uuid = ANY (ids)) <> 2
        OR (SELECT count(*) FROM jsonb_array_elements(data->'profiles') p
        WHERE (p->>'user_id')::uuid = ANY (ids)) <> 2
    THEN RAISE EXCEPTION 'TEST: staff did not get both drivers'; END IF;

    IF EXISTS (SELECT 1 FROM jsonb_array_elements(data->'profiles') p
        WHERE NOT (p ?& ARRAY['user_id', 'name']) OR (SELECT count(*) FROM jsonb_object_keys(p)) <> 2)
        OR data::text LIKE '%SECRET%' OR data::text LIKE '%a@example.test%'
    THEN RAISE EXCEPTION 'TEST: profile fields beyond the name reached staff'; END IF;

    IF EXISTS (SELECT 1 FROM jsonb_array_elements(data->'weeks') w
        WHERE NOT (w ?& ARRAY['driver_id', 'period_start', 'average_score', 'trip_count'])
            OR (SELECT count(*) FROM jsonb_object_keys(w)) <> 4)
    THEN RAISE EXCEPTION 'TEST: unexpected fields in weekly rows'; END IF;

    IF (SELECT count(*) FROM jsonb_array_elements(one->'weeks')) <> 1
        OR (one->'weeks'->0->>'driver_id')::uuid <> (SELECT b FROM risk_ids)
        OR (one->'weeks'->0->>'average_score')::numeric <> 60
        OR (SELECT count(*) FROM jsonb_array_elements(one->'profiles')) <> 1
    THEN RAISE EXCEPTION 'TEST: one-driver read is wrong'; END IF;

    IF (SELECT count(*) FROM jsonb_array_elements(
            public.company_driver_risk_data('2026-11-17T00:00:00-05:00', NULL)->'weeks') w
        WHERE (w->>'driver_id')::uuid = ANY (ids)) <> 0
    THEN RAISE EXCEPTION 'TEST: since filter did not apply'; END IF;

    -- The tables themselves are unchanged: no direct reading of other drivers.
    IF EXISTS (SELECT 1 FROM public.drivers WHERE user_id = ANY (ids))
        OR EXISTS (SELECT 1 FROM public.score_averages WHERE driver_id = ANY (ids))
    THEN RAISE EXCEPTION 'TEST: staff can read the tables directly'; END IF;
END $$;

-- Staff removed: the access goes with it.
RESET ROLE;
DELETE FROM public.company_staff WHERE user_id = (SELECT staff FROM risk_ids);
SET LOCAL ROLE authenticated;

DO $$ BEGIN
    BEGIN
        PERFORM public.company_driver_risk_data();
        RAISE EXCEPTION 'TEST: removed staff kept access';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;

RESET ROLE;
DO $$ BEGIN
    IF has_function_privilege('anon', 'public.company_driver_risk_data(timestamptz, uuid)', 'EXECUTE')
    THEN RAISE EXCEPTION 'TEST: anonymous access allowed'; END IF;
END $$;

SELECT 'Company driver risk access checks passed' AS result;
ROLLBACK;
