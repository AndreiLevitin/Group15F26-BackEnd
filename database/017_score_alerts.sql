-- AB#156. Apply once as owner after the existing project migrations.
-- Defaults agreed in Task 157.
BEGIN;

CREATE TABLE public.score_alert_settings (
    singleton_id INTEGER PRIMARY KEY DEFAULT 1 CHECK (singleton_id = 1),
    window_days INTEGER NOT NULL DEFAULT 30 CHECK (window_days BETWEEN 1 AND 365),
    change_percent NUMERIC NOT NULL DEFAULT 10
        CHECK (change_percent > 0 AND change_percent < 'Infinity'::numeric),
    low_score_floor NUMERIC NOT NULL DEFAULT 70
        CHECK (low_score_floor BETWEEN 0 AND 100),
    revision UUID NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO public.score_alert_settings (singleton_id) VALUES (1);

CREATE TABLE public.score_alert_states (
    driver_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    average_score NUMERIC(5,2) CHECK (average_score BETWEEN 0 AND 100),
    trip_count INTEGER NOT NULL CHECK (trip_count >= 0),
    config_revision UUID NOT NULL,
    calculated_at TIMESTAMPTZ NOT NULL,
    CHECK ((trip_count = 0) = (average_score IS NULL))
);

CREATE TABLE public.driver_score_alerts (
    alert_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    driver_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('low_score', 'significant_change')),
    previous_score NUMERIC(5,2) CHECK (previous_score BETWEEN 0 AND 100),
    current_score NUMERIC(5,2) NOT NULL CHECK (current_score BETWEEN 0 AND 100),
    change_percent NUMERIC,
    window_days INTEGER NOT NULL CHECK (window_days BETWEEN 1 AND 365),
    change_threshold_percent NUMERIC NOT NULL
        CHECK (change_threshold_percent > 0 AND change_threshold_percent < 'Infinity'::numeric),
    low_score_floor NUMERIC NOT NULL CHECK (low_score_floor BETWEEN 0 AND 100),
    created_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
    read_at TIMESTAMPTZ
);

CREATE INDEX driver_score_alerts_history
    ON public.driver_score_alerts (driver_id, created_at DESC, alert_id DESC);

ALTER TABLE public.score_alert_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.score_alert_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.driver_score_alerts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.score_alert_settings, public.score_alert_states,
    public.driver_score_alerts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.score_alert_settings, public.score_alert_states,
    public.driver_score_alerts TO service_role;
GRANT SELECT ON public.driver_score_alerts TO authenticated;

CREATE POLICY driver_score_alerts_select_own ON public.driver_score_alerts
    FOR SELECT TO authenticated
    USING (driver_id = (SELECT auth.uid()));

CREATE FUNCTION public.refresh_driver_score_alerts(
    p_driver_id UUID,
    p_as_of TIMESTAMPTZ,
    p_emit BOOLEAN DEFAULT true
) RETURNS VOID
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = '' AS $$
DECLARE
    settings public.score_alert_settings%ROWTYPE;
    previous public.score_alert_states%ROWTYPE;
    window_start TIMESTAMPTZ;
    current_average NUMERIC;
    current_count INTEGER;
    percent_change NUMERIC;
    emit_alerts BOOLEAN;
BEGIN
    IF p_driver_id IS NULL THEN RETURN; END IF;
    IF p_as_of IS NULL OR NOT isfinite(p_as_of) THEN
        RAISE EXCEPTION 'A finite calculation time is required';
    END IF;

    SELECT * INTO STRICT settings
    FROM public.score_alert_settings WHERE singleton_id = 1;

    INSERT INTO public.score_alert_states
        (driver_id, average_score, trip_count, config_revision, calculated_at)
    VALUES (p_driver_id, NULL, 0, settings.revision, p_as_of)
    ON CONFLICT (driver_id) DO NOTHING;

    SELECT * INTO STRICT previous
    FROM public.score_alert_states
    WHERE driver_id = p_driver_id FOR UPDATE;

    -- An older request must not replace a newer comparison baseline.
    IF p_as_of < previous.calculated_at THEN RETURN; END IF;

    window_start := (
        date_trunc('day', p_as_of AT TIME ZONE 'America/Toronto')
        - (settings.window_days - 1) * interval '1 day'
    ) AT TIME ZONE 'America/Toronto';

    -- Reuse the stored average for the agreed default window.
    IF settings.window_days = 30 THEN
        SELECT a.average_score, a.trip_count
        INTO current_average, current_count
        FROM public.score_averages a
        WHERE a.driver_id = p_driver_id
            AND a.period_type = 'last_30_days'
            AND a.period_start = window_start
            AND a.calculated_at = p_as_of;
    END IF;

    -- Other configured windows, or initial setup without a current row.
    IF current_count IS NULL THEN
        SELECT round(avg(t.trip_score), 2), count(t.trip_score)::integer
        INTO current_average, current_count
        FROM public.trips t
        WHERE t.user_id = p_driver_id AND t.status = 'Completed'
            AND t.trip_score IS NOT NULL AND NOT t.is_excluded
            AND t.start_time >= window_start AND t.start_time <= p_as_of;
    END IF;

    -- Changed settings establish a fresh comparison baseline.
    emit_alerts := p_emit AND previous.config_revision = settings.revision;

    IF previous.average_score > 0 AND current_average IS NOT NULL THEN
        percent_change := (current_average - previous.average_score)
            * 100 / previous.average_score;
    END IF;

    -- Notify on entering the low-score band, without repeated low alerts.
    IF emit_alerts AND current_average < settings.low_score_floor
        AND (
            previous.average_score IS NULL
            OR previous.average_score >= settings.low_score_floor
        ) THEN
        INSERT INTO public.driver_score_alerts
            (driver_id, kind, previous_score, current_score, change_percent,
             window_days, change_threshold_percent, low_score_floor, created_at)
        VALUES (
            p_driver_id, 'low_score', previous.average_score, current_average,
            percent_change, settings.window_days, settings.change_percent,
            settings.low_score_floor, p_as_of
        );
    END IF;

    -- Relative percent, not score points; exactly 10% does not alert.
    -- A missing or zero previous average has no defined relative percentage.
    IF emit_alerts AND previous.average_score > 0
        AND current_average IS NOT NULL
        AND abs(current_average - previous.average_score) * 100
            > previous.average_score * settings.change_percent THEN
        INSERT INTO public.driver_score_alerts
            (driver_id, kind, previous_score, current_score, change_percent,
             window_days, change_threshold_percent, low_score_floor, created_at)
        VALUES (
            p_driver_id, 'significant_change', previous.average_score,
            current_average, percent_change, settings.window_days,
            settings.change_percent, settings.low_score_floor, p_as_of
        );
    END IF;

    UPDATE public.score_alert_states
    SET average_score = current_average,
        trip_count = current_count,
        config_revision = settings.revision,
        calculated_at = p_as_of
    WHERE driver_id = p_driver_id;
END $$;

REVOKE ALL ON FUNCTION
    public.refresh_driver_score_alerts(UUID, TIMESTAMPTZ, BOOLEAN)
    FROM PUBLIC, anon, authenticated;

-- Existing accounts start without historical notifications.
DO $$
DECLARE
    target UUID;
BEGIN
    FOR target IN SELECT id FROM auth.users ORDER BY id
    LOOP
        PERFORM public.refresh_driver_score_alerts(
            target, statement_timestamp(), false
        );
    END LOOP;
END $$;

-- Keep the existing calculation and check alerts at its end.
CREATE OR REPLACE FUNCTION public.recompute_score_averages(
    p_driver_id UUID,
    p_as_of TIMESTAMPTZ DEFAULT statement_timestamp()
) RETURNS VOID
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = '' AS $$
DECLARE
    local_day TIMESTAMPTZ;
    rolling_start TIMESTAMPTZ;
BEGIN
    IF p_driver_id IS NULL THEN RETURN; END IF;

    IF p_as_of IS NULL OR NOT isfinite(p_as_of) THEN
        RAISE EXCEPTION 'A finite calculation time is required';
    END IF;

    local_day := date_trunc(
        'day', p_as_of AT TIME ZONE 'America/Toronto'
    ) AT TIME ZONE 'America/Toronto';

    rolling_start := (
        local_day AT TIME ZONE 'America/Toronto' - interval '29 days'
    ) AT TIME ZONE 'America/Toronto';

    -- Lock the driver's fixed all-time row before reading trips.
    -- This date identifies the bucket; it does not filter trip dates.
    INSERT INTO public.score_averages AS a
        (driver_id, period_type, period_start,
         average_score, trip_count, calculated_at)
    VALUES (
        p_driver_id, 'all_time', '1970-01-01T00:00:00Z',
        NULL, 0, p_as_of
    )
    ON CONFLICT (driver_id, period_type, period_start)
        DO UPDATE SET calculated_at = a.calculated_at;

    WITH eligible AS MATERIALIZED (
        SELECT start_time, trip_score
        FROM public.trips
        WHERE user_id = p_driver_id
            AND status = 'Completed'
            AND trip_score IS NOT NULL
            AND NOT is_excluded
            AND start_time <= p_as_of
    ), calendar_keys AS (
        -- Keep historical buckets even when their final trip is excluded.
        SELECT period_type, period_start
        FROM public.score_averages
        WHERE driver_id = p_driver_id
            AND period_type IN ('day', 'week', 'month', 'year')

        UNION

        SELECT p.period_type,
            date_trunc(
                p.period_type,
                e.start_time AT TIME ZONE 'America/Toronto'
            ) AT TIME ZONE 'America/Toronto'
        FROM eligible e
        CROSS JOIN (
            VALUES ('day'), ('week'), ('month'), ('year')
        ) p(period_type)

        UNION

        SELECT p.period_type,
            date_trunc(
                p.period_type,
                p_as_of AT TIME ZONE 'America/Toronto'
            ) AT TIME ZONE 'America/Toronto'
        FROM (
            VALUES ('day'), ('week'), ('month'), ('year')
        ) p(period_type)
    ), periods AS (
        SELECT period_type, period_start,
            (
                period_start AT TIME ZONE 'America/Toronto' +
                CASE period_type
                    WHEN 'day' THEN interval '1 day'
                    WHEN 'week' THEN interval '1 week'
                    WHEN 'month' THEN interval '1 month'
                    ELSE interval '1 year'
                END
            ) AT TIME ZONE 'America/Toronto' AS period_end
        FROM calendar_keys

        UNION ALL

        SELECT 'last_30_days', rolling_start, p_as_of

        UNION ALL

        SELECT 'all_time',
            '1970-01-01T00:00:00Z'::timestamptz, p_as_of
    )
    INSERT INTO public.score_averages
        (driver_id, period_type, period_start,
         average_score, trip_count, calculated_at)
    SELECT p_driver_id, p.period_type, p.period_start,
        round(avg(e.trip_score), 2),
        count(e.trip_score)::integer,
        p_as_of
    FROM periods p
    LEFT JOIN eligible e ON
        p.period_type = 'all_time'
        OR (
            e.start_time >= p.period_start
            AND (
                e.start_time < p.period_end
                OR (
                    p.period_type = 'last_30_days'
                    AND e.start_time = p.period_end
                )
            )
        )
    GROUP BY p.period_type, p.period_start
    ON CONFLICT (driver_id, period_type, period_start)
    DO UPDATE SET
        average_score = EXCLUDED.average_score,
        trip_count = EXCLUDED.trip_count,
        calculated_at = EXCLUDED.calculated_at;

    -- Keep only the current rolling window.
    DELETE FROM public.score_averages
    WHERE driver_id = p_driver_id
        AND period_type = 'last_30_days'
        AND period_start <> rolling_start;

    -- Alerts and averages commit or roll back together.
    PERFORM public.refresh_driver_score_alerts(p_driver_id, p_as_of);
END $$;

-- Only the backend can synchronize deployment configuration.
CREATE FUNCTION public.configure_score_alerts(
    p_window_days INTEGER,
    p_change_percent NUMERIC,
    p_low_score_floor NUMERIC
) RETURNS UUID
LANGUAGE plpgsql
SET search_path = '' AS $$
DECLARE
    current_revision UUID;
BEGIN
    IF p_window_days IS NULL OR p_window_days NOT BETWEEN 1 AND 365
        OR p_change_percent IS NULL
        OR NOT (
            p_change_percent > 0
            AND p_change_percent < 'Infinity'::numeric
        )
        OR p_low_score_floor IS NULL
        OR p_low_score_floor NOT BETWEEN 0 AND 100 THEN
        RAISE EXCEPTION 'Invalid score alert configuration'
            USING ERRCODE = '22023';
    END IF;

    UPDATE public.score_alert_settings
    SET window_days = p_window_days,
        change_percent = p_change_percent,
        low_score_floor = p_low_score_floor,
        revision = gen_random_uuid()
    WHERE singleton_id = 1
        AND ROW(window_days, change_percent, low_score_floor)
            IS DISTINCT FROM ROW(
                p_window_days, p_change_percent, p_low_score_floor
            );

    SELECT revision INTO STRICT current_revision
    FROM public.score_alert_settings WHERE singleton_id = 1;
    RETURN current_revision;
END $$;

REVOKE ALL ON FUNCTION
    public.configure_score_alerts(INTEGER, NUMERIC, NUMERIC)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
    public.configure_score_alerts(INTEGER, NUMERIC, NUMERIC)
    TO service_role;

-- Only the verified owner can mark an alert as read.
CREATE FUNCTION public.mark_my_score_alert_read(p_alert_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = '' AS $$
DECLARE
    caller UUID := auth.uid();
BEGIN
    IF caller IS NULL THEN
        RAISE EXCEPTION 'Authentication required'
            USING ERRCODE = '28000';
    END IF;

    UPDATE public.driver_score_alerts
    SET read_at = coalesce(read_at, statement_timestamp())
    WHERE alert_id = p_alert_id AND driver_id = caller;
    RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION public.mark_my_score_alert_read(UUID)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_my_score_alert_read(UUID)
    TO authenticated;

COMMIT;
