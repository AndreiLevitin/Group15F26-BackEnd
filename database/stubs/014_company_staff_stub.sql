-- STUB for AB#123 (story 122). Stands in for 014_weekly_summary_staff_access.sql
-- from AB#129 (PR #38), which is not on main yet.
--
-- Run it ONLY in a database where the real 014 has NOT been applied, so
-- migration 017 and tests/company-driver-risk-access.sql can run before
-- AB#129 merges. Do not run it where 014 is already applied, and once 014
-- is applied, do not run 014 over it: drop the stub's objects first
-- (bottom of this file).
--
-- It creates the same company_staff table and is_company_staff() function
-- as AB#129, with the same definitions, and nothing else (no weekly summary
-- policy). DELETE THIS FILE when AB#129 merges.

BEGIN;

CREATE TABLE public.company_staff (
    user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp()
);

ALTER TABLE public.company_staff ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.company_staff FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.company_staff TO service_role;

CREATE FUNCTION public.is_company_staff()
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.company_staff
        WHERE user_id = (SELECT auth.uid())
    );
$$;

REVOKE ALL ON FUNCTION public.is_company_staff()
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_company_staff()
    TO authenticated, service_role;

COMMIT;

-- To remove the stub before applying the real 014 (also drops 017's
-- function, which depends on it; re-run 017 after 014):
--   DROP FUNCTION public.company_driver_risk_data(TIMESTAMPTZ, UUID);
--   DROP FUNCTION public.is_company_staff();
--   DROP TABLE public.company_staff;
