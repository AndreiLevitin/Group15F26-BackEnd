-- AB#129. Apply after 013_weekly_summaries.sql.
-- Company staff membership is managed only by the database owner/backend.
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

CREATE POLICY weekly_summaries_select_staff
    ON public.weekly_summaries
    FOR SELECT TO authenticated
    USING ((SELECT public.is_company_staff()));

COMMIT;
