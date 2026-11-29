-- 015_trip_recorded_start_time.sql: AB#118
-- Run once in the Supabase SQL editor, as owner, after migrations 001–014.
--
-- A trip detected automatically began before the app could create it:
-- the conditions recorded under AB#117 set its start back to when the
-- driving began. The app sends that moment with the start-trip request
-- and the backend stores it as the trip's start_time, so the column has
-- to be added to the insert grant or the insert fails.

BEGIN;

-- The insert grant in 012 named user_id, status and permission_level.
-- Trips are inserted with the caller's token, so the recorded start
-- column has to be named here too. Nothing else about the grant, the
-- policies in 006, or the table changes: start_time keeps its default,
-- which still fills the column for every start that sends no time.
GRANT INSERT (user_id, status, permission_level, start_time) ON public.trips TO authenticated;

COMMIT;