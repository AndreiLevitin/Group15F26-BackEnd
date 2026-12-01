-- AB#125 seed for scripts/prove-company-risk.mjs (story 122 proving test).
-- Run as owner in the Supabase SQL editor right before the script, then run
-- company-risk-proving-cleanup.sql afterwards. This seed COMMITS, because
-- the live API has to see it. Re-running it first removes the last seed.
--
-- Eight made-up drivers (emails proving-125-<label>@example.com, names
-- "Proving 125 <label>") with completed, scored trips at known times.
-- The AB#93 trigger stores their weekly averages, exactly as for real
-- trips. "Now" trips start 1 hour ago; older trips start exactly 5 or 26
-- weeks before that on Toronto's clock (same weekday and time, across
-- daylight saving), so a driver's trips always keep their week distance
-- and the result does not depend on the day it runs. The script holds
-- the expected answer for each driver.
BEGIN;

-- Week arithmetic on Toronto's calendar, like the stored averages.
SET LOCAL timezone = 'America/Toronto';

-- 1. Remove any earlier seed (same statements as the clean-up file).
CREATE TEMP TABLE proving_125_old ON COMMIT DROP AS
SELECT id FROM auth.users WHERE email LIKE 'proving-125-%@example.com';
DELETE FROM public.trips WHERE user_id IN (SELECT id FROM proving_125_old);
DELETE FROM public.score_averages WHERE driver_id IN (SELECT id FROM proving_125_old);
DELETE FROM public.weekly_summaries WHERE driver_id IN (SELECT id FROM proving_125_old);
DELETE FROM public.policies WHERE driver_id IN (SELECT id FROM proving_125_old);
DELETE FROM public.vehicles WHERE driver_id IN (SELECT id FROM proving_125_old);
DELETE FROM public.drivers WHERE user_id IN (SELECT id FROM proving_125_old);
DELETE FROM public.user_consent WHERE user_id IN (SELECT id FROM proving_125_old);
DELETE FROM auth.users WHERE id IN (SELECT id FROM proving_125_old);

-- 2. The drivers.
CREATE TEMP TABLE proving_125 ON COMMIT DROP AS
SELECT label, gen_random_uuid() AS id
FROM unnest(ARRAY[
    'low-edge', 'medium-top', 'medium-edge', 'high',
    'improving', 'worsening', 'not-enough', 'recent-counts-most'
]) AS label;

-- The auth service reads these columns as text, so they are '' not NULL
-- (NULLs here break the dashboard's user list). The accounts have no
-- password and are never signed in to; only their data is read.
INSERT INTO auth.users (
    id, instance_id, aud, role, email,
    confirmation_token, recovery_token, email_change_token_new, email_change,
    email_change_token_current, phone_change, phone_change_token, reauthentication_token,
    created_at, updated_at
)
SELECT id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
    'proving-125-' || label || '@example.com',
    '', '', '', '', '', '', '', '',
    statement_timestamp(), statement_timestamp()
FROM proving_125;

INSERT INTO public.drivers (user_id, name, email)
SELECT id, 'Proving 125 ' || label, 'proving-125-' || label || '@example.com' FROM proving_125;

-- 3. Their trips: (label, weeks before now, score).
INSERT INTO public.trips (user_id, start_time, end_time, status, trip_score)
SELECT p.id,
    statement_timestamp() - interval '1 hour' - t.weeks_ago * interval '7 days',
    statement_timestamp() - interval '30 minutes' - t.weeks_ago * interval '7 days',
    'Completed', t.score
FROM (VALUES
    -- Mean 84.5, shown 85: LOW (the low edge counts the shown score).
    ('low-edge', 0, 84), ('low-edge', 0, 85), ('low-edge', 0, 84), ('low-edge', 0, 85),
    -- 84: MEDIUM (top of medium).
    ('medium-top', 0, 84), ('medium-top', 0, 84), ('medium-top', 0, 84),
    -- Mean 69.5, shown 70: MEDIUM.
    ('medium-edge', 0, 69), ('medium-edge', 0, 70), ('medium-edge', 0, 69), ('medium-edge', 0, 70),
    -- Mean 69.33, shown 69: HIGH.
    ('high', 0, 69), ('high', 0, 69), ('high', 0, 70),
    -- 60 five weeks ago, 80 now: IMPROVING by 20.
    ('improving', 5, 60), ('improving', 5, 60), ('improving', 5, 60),
    ('improving', 0, 80), ('improving', 0, 80), ('improving', 0, 80),
    -- 90 five weeks ago, 70 now: WORSENING by 20.
    ('worsening', 5, 90), ('worsening', 5, 90), ('worsening', 5, 90),
    ('worsening', 0, 70), ('worsening', 0, 70), ('worsening', 0, 70),
    -- Only 2 trips: a score but NO GROUP.
    ('not-enough', 0, 90), ('not-enough', 0, 90),
    -- Ten trips at 98 half a year ago, three at 60 now. A plain average
    -- (89.2) would be LOW; recent driving counts most, so HIGH.
    ('recent-counts-most', 26, 98), ('recent-counts-most', 26, 98), ('recent-counts-most', 26, 98),
    ('recent-counts-most', 26, 98), ('recent-counts-most', 26, 98), ('recent-counts-most', 26, 98),
    ('recent-counts-most', 26, 98), ('recent-counts-most', 26, 98), ('recent-counts-most', 26, 98),
    ('recent-counts-most', 26, 98),
    ('recent-counts-most', 0, 60), ('recent-counts-most', 0, 60), ('recent-counts-most', 0, 60)
) AS t(label, weeks_ago, score)
JOIN proving_125 p USING (label);

-- 4. The weekly averages the backend reads must now exist.
DO $$ BEGIN
    IF (SELECT count(DISTINCT driver_id) FROM public.score_averages
        WHERE period_type = 'week' AND trip_count > 0
            AND driver_id IN (SELECT id FROM proving_125)) <> 8
    THEN RAISE EXCEPTION 'AB#125 seed: weekly averages were not stored for all 8 drivers'; END IF;
END $$;

COMMIT;

-- The seeded drivers (the editor shows this last result).
SELECT u.email, u.id AS driver_id
FROM auth.users u
WHERE u.email LIKE 'proving-125-%@example.com'
ORDER BY u.email;
