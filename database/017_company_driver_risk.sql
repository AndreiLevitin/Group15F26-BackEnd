-- 017_company_driver_risk.sql: AB#123
-- Run once in the Supabase SQL editor, as owner, after migrations 001–016.
-- Needs company_staff and is_company_staff() from 014 (AB#129). Until that
-- merges, run database/stubs/014_company_staff_stub.sql first instead.
--
-- The company view (report Section 4) shows every driver's risk group and
-- how their score changes over time, worked out from the stored weekly
-- score_averages rows (AB#93) and labelled with the driver's profile name
-- (AB#102).
--
-- Staff get exactly that and nothing more: one function returning the
-- weekly rows that have a scored trip, and each driver's name.
-- No policy on the tables changes, so staff cannot read licence numbers or
-- the daily averages directly, drivers still read only their own rows,
-- and nobody can change anything through this. Everything comes back in
-- one statement, so a trip finishing mid-read cannot count a week twice.

BEGIN;

CREATE FUNCTION public.company_driver_risk_data(
    p_since TIMESTAMPTZ DEFAULT NULL,
    p_driver_id UUID DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = '' AS $$
BEGIN
    -- Membership is checked from the caller's own session, never a parameter.
    IF NOT public.is_company_staff() THEN
        RAISE EXCEPTION 'Company staff only' USING ERRCODE = '42501';
    END IF;

    RETURN jsonb_build_object(
        'weeks', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                'driver_id', a.driver_id,
                'period_start', a.period_start,
                'average_score', a.average_score,
                'trip_count', a.trip_count
            ) ORDER BY a.driver_id, a.period_start)
            FROM public.score_averages a
            WHERE a.period_type = 'week'
                AND a.trip_count > 0
                AND (p_since IS NULL OR a.period_start >= p_since)
                AND (p_driver_id IS NULL OR a.driver_id = p_driver_id)
        ), '[]'::jsonb),
        'profiles', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                'user_id', d.user_id,
                'name', d.name
            ) ORDER BY d.user_id)
            FROM public.drivers d
            WHERE p_driver_id IS NULL OR d.user_id = p_driver_id
        ), '[]'::jsonb)
    );
END $$;

REVOKE ALL ON FUNCTION public.company_driver_risk_data(TIMESTAMPTZ, UUID)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.company_driver_risk_data(TIMESTAMPTZ, UUID)
    TO authenticated;

COMMIT;
