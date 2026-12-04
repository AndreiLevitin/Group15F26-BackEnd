-- AB#128. Apply once as owner after migrations 001–012.
-- Weekly snapshots use Monday–Sunday dates in America/Toronto.
BEGIN;

CREATE TABLE public.weekly_summaries (
    summary_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    driver_id UUID NOT NULL REFERENCES auth.users(id),
    week_start DATE NOT NULL,
    week_end DATE NOT NULL,
    average_score NUMERIC(5,2) CHECK (average_score BETWEEN 0 AND 100),
    trip_count INTEGER NOT NULL CHECK (trip_count >= 0),
    generated_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
    UNIQUE (driver_id, week_start),
    CHECK (extract(isodow FROM week_start) = 1),
    CHECK (week_end = week_start + 6),
    CHECK ((trip_count = 0) = (average_score IS NULL))
);

ALTER TABLE public.weekly_summaries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.weekly_summaries FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.weekly_summaries TO service_role;
GRANT SELECT ON public.weekly_summaries TO authenticated;

CREATE POLICY weekly_summaries_select_own ON public.weekly_summaries
    FOR SELECT TO authenticated
    USING (driver_id = (SELECT auth.uid()));

CREATE FUNCTION public.generate_weekly_summaries(
    p_as_of TIMESTAMPTZ DEFAULT statement_timestamp()
) RETURNS JSONB
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = '' AS $$
DECLARE
    week_start_local DATE;
    week_start_instant TIMESTAMPTZ;
    inserted_count INTEGER;
BEGIN
    IF p_as_of IS NULL OR NOT isfinite(p_as_of) THEN
        RAISE EXCEPTION 'A finite generation time is required';
    END IF;

    -- Previous complete Ontario week, including across DST changes.
    week_start_local :=
        date_trunc('week', p_as_of AT TIME ZONE 'America/Toronto')::date - 7;
    week_start_instant :=
        week_start_local::timestamp AT TIME ZONE 'America/Toronto';

    -- Include accounts without a completed profile or any scored trips.
    -- AB#93 maintains weekly averages when scores/exclusions change.
    INSERT INTO public.weekly_summaries
        (driver_id, week_start, week_end, average_score, trip_count)
    SELECT u.id, week_start_local, week_start_local + 6,
        a.average_score, coalesce(a.trip_count, 0)
    FROM auth.users u
    LEFT JOIN public.score_averages a
        ON a.driver_id = u.id
        AND a.period_type = 'week'
        AND a.period_start = week_start_instant
    -- Summaries are fixed snapshots of the data available when generated.
    -- A trip uploaded later does not update an already issued summary.
    -- Retries preserve already issued summaries.
    ON CONFLICT (driver_id, week_start) DO NOTHING;

    GET DIAGNOSTICS inserted_count = ROW_COUNT;
    RETURN jsonb_build_object(
        'weekStart', week_start_local,
        'weekEnd', week_start_local + 6,
        'generatedCount', inserted_count,
        'timeZone', 'America/Toronto'
    );
END $$;

REVOKE ALL ON FUNCTION public.generate_weekly_summaries(TIMESTAMPTZ)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.generate_weekly_summaries(TIMESTAMPTZ)
    TO service_role;

COMMIT;
