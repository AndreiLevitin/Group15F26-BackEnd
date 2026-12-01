-- AB#125 clean-up. Run as owner in the Supabase SQL editor after the
-- proving run (and the seed runs it first, so a second run starts clean).
-- Removes only accounts whose email starts with "proving-125-" and ends
-- with "@example.com": the seeded drivers and the driver the script signs up.
BEGIN;

CREATE TEMP TABLE proving_125_ids ON COMMIT DROP AS
SELECT id FROM auth.users
WHERE email LIKE 'proving-125-%@example.com';

-- Trips first: their trigger recomputes averages, which are removed next.
DELETE FROM public.trips WHERE user_id IN (SELECT id FROM proving_125_ids);
DELETE FROM public.score_averages WHERE driver_id IN (SELECT id FROM proving_125_ids);
DELETE FROM public.weekly_summaries WHERE driver_id IN (SELECT id FROM proving_125_ids);
DELETE FROM public.policies WHERE driver_id IN (SELECT id FROM proving_125_ids);
DELETE FROM public.vehicles WHERE driver_id IN (SELECT id FROM proving_125_ids);
DELETE FROM public.drivers WHERE user_id IN (SELECT id FROM proving_125_ids);
DELETE FROM public.user_consent WHERE user_id IN (SELECT id FROM proving_125_ids);
DELETE FROM auth.users WHERE id IN (SELECT id FROM proving_125_ids);

COMMIT;
