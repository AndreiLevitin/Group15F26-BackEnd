-- AB#156. Run as owner in a disposable TEST database after migration 017.
BEGIN;

CREATE TEMP TABLE score_alert_test_ids AS
SELECT gen_random_uuid() AS a, gen_random_uuid() AS b, gen_random_uuid() AS c;
GRANT SELECT ON score_alert_test_ids TO authenticated;
CREATE TEMP TABLE score_alert_test_results (scenario TEXT, result TEXT);

CREATE FUNCTION pg_temp.check_score_alert(ok BOOLEAN, detail TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
    IF ok IS NOT TRUE THEN RAISE EXCEPTION 'TEST: %', detail; END IF;
END $$;

SELECT public.configure_score_alerts(30, 10, 70);
INSERT INTO auth.users(id, email)
SELECT a, a::text || '@example.test' FROM score_alert_test_ids
UNION ALL SELECT b, b::text || '@example.test' FROM score_alert_test_ids
UNION ALL SELECT c, c::text || '@example.test' FROM score_alert_test_ids;

INSERT INTO public.trips(user_id, start_time, status, trip_score)
SELECT a, (date_trunc('day', statement_timestamp() AT TIME ZONE 'America/Toronto') AT TIME ZONE 'America/Toronto'), 'Completed', 80
FROM score_alert_test_ids;

UPDATE public.trips SET trip_score = 72
WHERE user_id = (SELECT a FROM score_alert_test_ids);
SELECT pg_temp.check_score_alert(
    NOT EXISTS (SELECT 1 FROM public.driver_score_alerts
        WHERE driver_id = (SELECT a FROM score_alert_test_ids)),
    'exactly 10 percent must not alert');

UPDATE public.trips SET trip_score = 80
WHERE user_id = (SELECT a FROM score_alert_test_ids);
SELECT pg_temp.check_score_alert(
    EXISTS (SELECT 1 FROM public.driver_score_alerts
        WHERE driver_id = (SELECT a FROM score_alert_test_ids)
            AND kind = 'significant_change' AND change_percent > 10),
    'a relative increase must alert too');
DELETE FROM public.driver_score_alerts
WHERE driver_id = (SELECT a FROM score_alert_test_ids);

UPDATE public.trips SET trip_score = 71
WHERE user_id = (SELECT a FROM score_alert_test_ids);
SELECT pg_temp.check_score_alert(
    (SELECT count(*) = 1 AND bool_and(kind = 'significant_change'
        AND previous_score = 80 AND current_score = 71 AND change_percent = -11.25)
     FROM public.driver_score_alerts
     WHERE driver_id = (SELECT a FROM score_alert_test_ids)),
    '80 to 71 must be an 11.25 percent drop');

DELETE FROM public.driver_score_alerts
WHERE driver_id = (SELECT a FROM score_alert_test_ids);
UPDATE public.trips SET trip_score = 70
WHERE user_id = (SELECT a FROM score_alert_test_ids);
SELECT pg_temp.check_score_alert(
    NOT EXISTS (SELECT 1 FROM public.driver_score_alerts
        WHERE driver_id = (SELECT a FROM score_alert_test_ids)),
    '70 is not below the low-score floor');

UPDATE public.trips SET trip_score = 69
WHERE user_id = (SELECT a FROM score_alert_test_ids);
SELECT pg_temp.check_score_alert(
    (SELECT count(*) = 1 AND bool_and(kind = 'low_score')
     FROM public.driver_score_alerts
     WHERE driver_id = (SELECT a FROM score_alert_test_ids)),
    'entering the low band must produce one low alert');

UPDATE public.trips SET trip_score = 60
WHERE user_id = (SELECT a FROM score_alert_test_ids);
SELECT public.recompute_score_averages(a) FROM score_alert_test_ids;
SELECT public.recompute_score_averages(a) FROM score_alert_test_ids;
SELECT pg_temp.check_score_alert(
    (SELECT count(*) = 2 AND count(*) FILTER (WHERE kind = 'low_score') = 1
     FROM public.driver_score_alerts
     WHERE driver_id = (SELECT a FROM score_alert_test_ids)),
    'repeated reads must not duplicate alerts');
INSERT INTO score_alert_test_results VALUES ('thresholds_and_retries', 'passed');

SELECT public.recompute_score_averages(b) FROM score_alert_test_ids;
SELECT pg_temp.check_score_alert(
    EXISTS (SELECT 1 FROM public.score_alert_states
        WHERE driver_id = (SELECT b FROM score_alert_test_ids)
            AND average_score IS NULL AND trip_count = 0)
    AND NOT EXISTS (SELECT 1 FROM public.driver_score_alerts
        WHERE driver_id = (SELECT b FROM score_alert_test_ids)),
    'an empty account must not get an invented score or alert');

INSERT INTO public.trips(user_id, start_time, status, trip_score)
SELECT b, (date_trunc('day', statement_timestamp() AT TIME ZONE 'America/Toronto') AT TIME ZONE 'America/Toronto'), 'Completed', 0
FROM score_alert_test_ids;
UPDATE public.trips SET trip_score = 10
WHERE user_id = (SELECT b FROM score_alert_test_ids);
SELECT pg_temp.check_score_alert(
    (SELECT count(*) = 1 AND bool_and(kind = 'low_score'
        AND current_score = 0 AND previous_score IS NULL AND change_percent IS NULL)
     FROM public.driver_score_alerts
     WHERE driver_id = (SELECT b FROM score_alert_test_ids)),
    'zero is valid; a percentage change from zero is undefined');
INSERT INTO score_alert_test_results VALUES ('empty_and_zero_scores', 'passed');

-- Today and the preceding 29 Ontario dates.
INSERT INTO public.trips(user_id, start_time, status, trip_score, is_excluded)
SELECT i.c, v.started, v.status, v.score, v.excluded
FROM score_alert_test_ids i CROSS JOIN (VALUES
    ((date_trunc('day', statement_timestamp() AT TIME ZONE 'America/Toronto') AT TIME ZONE 'America/Toronto'), 'Completed', 80, false),
    ((date_trunc('day', statement_timestamp() AT TIME ZONE 'America/Toronto')
        - interval '29 days') AT TIME ZONE 'America/Toronto', 'Completed', 0, false),
    ((date_trunc('day', statement_timestamp() AT TIME ZONE 'America/Toronto')
        - interval '29 days') AT TIME ZONE 'America/Toronto'
        - interval '1 second', 'Completed', 100, false),
    ((date_trunc('day', statement_timestamp() AT TIME ZONE 'America/Toronto') AT TIME ZONE 'America/Toronto'), 'Completed', 100, true),
    ((date_trunc('day', statement_timestamp() AT TIME ZONE 'America/Toronto') AT TIME ZONE 'America/Toronto'), 'Processing', 100, false),
    ((date_trunc('day', statement_timestamp() AT TIME ZONE 'America/Toronto') AT TIME ZONE 'America/Toronto'), 'Completed', NULL, false)
) v(started, status, score, excluded);

SELECT public.recompute_score_averages(c) FROM score_alert_test_ids;
SELECT pg_temp.check_score_alert(
    EXISTS (SELECT 1 FROM public.score_alert_states
        WHERE driver_id = (SELECT c FROM score_alert_test_ids)
            AND average_score = 40 AND trip_count = 2),
    'only eligible trips inside the rolling window count');
INSERT INTO score_alert_test_results VALUES ('rolling_window_and_eligibility', 'passed');

CREATE TEMP TABLE alert_state_before AS SELECT * FROM public.score_alert_states;
CREATE TEMP TABLE alert_averages_before AS SELECT * FROM public.score_averages;
CREATE TEMP TABLE alerts_before AS SELECT * FROM public.driver_score_alerts;

CREATE FUNCTION public.reject_score_alert_test() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.driver_id = (SELECT a FROM score_alert_test_ids) THEN
        RAISE EXCEPTION 'forced alert failure' USING ERRCODE = 'P0156';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER reject_score_alert_test BEFORE INSERT ON public.driver_score_alerts
FOR EACH ROW EXECUTE FUNCTION public.reject_score_alert_test();

DO $$ BEGIN
    BEGIN
        UPDATE public.trips SET trip_score = 90
        WHERE user_id = (SELECT a FROM score_alert_test_ids);
        RAISE EXCEPTION 'TEST: expected an alert failure';
    EXCEPTION WHEN SQLSTATE 'P0156' THEN NULL;
    END;
END $$;

SELECT pg_temp.check_score_alert(
    (SELECT trip_score = 60 FROM public.trips
        WHERE user_id = (SELECT a FROM score_alert_test_ids))
    AND NOT EXISTS (TABLE public.score_alert_states EXCEPT TABLE alert_state_before)
    AND NOT EXISTS (TABLE alert_state_before EXCEPT TABLE public.score_alert_states)
    AND NOT EXISTS (TABLE public.score_averages EXCEPT TABLE alert_averages_before)
    AND NOT EXISTS (TABLE alert_averages_before EXCEPT TABLE public.score_averages)
    AND NOT EXISTS (TABLE public.driver_score_alerts EXCEPT TABLE alerts_before)
    AND NOT EXISTS (TABLE alerts_before EXCEPT TABLE public.driver_score_alerts),
    'failed notification must roll back trip, averages, state and alerts');

DROP TRIGGER reject_score_alert_test ON public.driver_score_alerts;
DROP FUNCTION public.reject_score_alert_test();
INSERT INTO score_alert_test_results VALUES ('atomic_rollback', 'passed');

CREATE TEMP TABLE chosen_score_alert AS
SELECT alert_id FROM public.driver_score_alerts
WHERE driver_id = (SELECT a FROM score_alert_test_ids) LIMIT 1;
GRANT SELECT ON chosen_score_alert TO authenticated;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', b)::text, true)
FROM score_alert_test_ids;
SELECT pg_temp.check_score_alert(
    NOT EXISTS (SELECT 1 FROM public.driver_score_alerts
        WHERE driver_id = (SELECT a FROM score_alert_test_ids))
    AND NOT public.mark_my_score_alert_read((SELECT alert_id FROM chosen_score_alert)),
    'another account must not read or mark the alert');

SELECT set_config('request.jwt.claims', jsonb_build_object('sub', a)::text, true)
FROM score_alert_test_ids;
SELECT pg_temp.check_score_alert(
    public.mark_my_score_alert_read((SELECT alert_id FROM chosen_score_alert))
    AND public.mark_my_score_alert_read((SELECT alert_id FROM chosen_score_alert)),
    'the owner can mark the same alert repeatedly');
RESET ROLE;

SELECT pg_temp.check_score_alert(
    NOT has_function_privilege('authenticated',
        'public.configure_score_alerts(integer,numeric,numeric)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated',
        'public.refresh_driver_score_alerts(uuid,timestamp with time zone,boolean)', 'EXECUTE'),
    'regular accounts must not change settings or evaluate other drivers');
INSERT INTO score_alert_test_results VALUES ('owner_only_access', 'passed');

CREATE TEMP TABLE alert_config_before AS SELECT revision FROM public.score_alert_settings;
SELECT public.configure_score_alerts(30, 10, 70);
SELECT pg_temp.check_score_alert(
    (SELECT revision FROM public.score_alert_settings) = (SELECT revision FROM alert_config_before),
    'unchanged settings must preserve the comparison baseline');

SELECT public.configure_score_alerts(1, 5, 65);
SELECT public.recompute_score_averages(c) FROM score_alert_test_ids;
SELECT pg_temp.check_score_alert(
    EXISTS (SELECT 1 FROM public.score_alert_states
        WHERE driver_id = (SELECT c FROM score_alert_test_ids)
            AND average_score = 80 AND trip_count = 1),
    'an overridden one-day window must exclude the older scored trip');

SELECT public.recompute_score_averages(a) FROM score_alert_test_ids;
SELECT pg_temp.check_score_alert(
    (SELECT count(*) FROM public.driver_score_alerts) = (SELECT count(*) FROM alerts_before),
    'changing configuration must not create a false score-change alert');

UPDATE public.trips SET trip_score = 64
WHERE user_id = (SELECT a FROM score_alert_test_ids);
SELECT pg_temp.check_score_alert(
    EXISTS (SELECT 1 FROM public.driver_score_alerts
        WHERE driver_id = (SELECT a FROM score_alert_test_ids)
            AND previous_score = 60 AND current_score = 64
            AND window_days = 1 AND change_threshold_percent = 5 AND low_score_floor = 65),
    'configured thresholds must be used by automatic alerts');
INSERT INTO score_alert_test_results VALUES ('configuration_overrides', 'passed');

SELECT * FROM score_alert_test_results ORDER BY scenario;
ROLLBACK;
