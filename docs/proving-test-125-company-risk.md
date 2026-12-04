# Proving test: story 122 company view (AB#125)

Story 122 / report Section 4: the company sees each driver's risk group
(85–100 low, 70–84 medium, below 70 high) and how their score changes over
time, from the stored weekly averages. This test proves it on the live
backend: `GET /api/company-drivers` and `GET /api/company-driver-scores`
(AB#123), with the risk groups, trends and history worked out for drivers
whose trips are known.

## What it proves

1. **Only company staff.** No token is 401; an ordinary driver is 403 on
   both endpoints, even when the request asks to be staff; staff get 200.
2. **Risk groups.** The backend's thresholds are 85 and 70. Eight seeded
   drivers get exactly the expected group, recent score, shown score and
   trip count, including both edges: a 84.5 average (shown 85) is low, 84
   is medium, 69.5 (shown 70) is medium, 69.33 is high, and 2 trips give no
   group. Every listed driver, real ones included, has a `shownScore` that
   is the whole `recentScore` and a group that matches it. The riskiest
   are listed first.
3. **Score over time.** An improving driver (60 → 80) and a worsening one
   (90 → 70) show the right trend and change; each seeded driver's weekly
   history comes back oldest first, and the recent score recomputed
   independently from those weeks matches the one the company sees. A
   driver with a strong record half a year ago and poor driving now is
   high risk, where a plain average would have said low. Unknown driver:
   404; malformed id: 400.

The expected answers were worked out by AB#123's own `assessDriver()` over
the same trips, and are listed in the script next to the seed's trips.

## How to run

Needs AB#123 deployed, migrations 013, 014 and 018 applied, and a staff
account (an account with a row in `company_staff`):

```sql
INSERT INTO public.company_staff (user_id)
SELECT id FROM auth.users WHERE email = '<staff email>';
```

1. Supabase SQL editor: run `scripts/fixtures/company-risk-proving-seed.sql`.
   It commits eight made-up drivers (`proving-125-<label>@example.com`) and
   their completed trips, and ends by listing them.
2. Right after, from the backend repo (Node 24):

   ```powershell
   $env:PROVE_STAFF_EMAIL = '<staff email>'
   $env:PROVE_STAFF_PASSWORD = [Net.NetworkCredential]::new('', (Read-Host 'Staff password' -AsSecureString)).Password
   node scripts/prove-company-risk.mjs https://revolutioninsure-back-end.vercel.app
   Remove-Item Env:PROVE_STAFF_PASSWORD
   ```

3. Supabase SQL editor: run `scripts/fixtures/company-risk-proving-cleanup.sql`.
   It removes every `proving-125-…@example.com` account and its rows,
   including the ordinary driver the script signs up.

Exit codes: 0 every check passed; 1 a check failed (file a Bug against
story 122); 2 setup failed (backend unreachable, seed missing, staff
sign-in refused), not a product bug.

The seed's "now" trips start an hour before it runs and its older trips
exactly 5 or 26 weeks before that on Toronto's clock, so a driver's trips
keep their week distance across daylight saving and the expected answers
hold whichever day it runs. Run the script on the same day as the seed.
The seeded accounts have no password and cannot sign in.

## Results

Dry run (not production), 2026-12-04: the script against AB#123's real
handler code (with `shownScore`), with the database answers built from the
seed's trips the way the AB#93 trigger stores them, plus a real-looking
driver and a driver with no trips: **32/32 checks passed**, exit 0.

Production run: not yet; it needs AB#123 merged and deployed and migration
018 applied. Record the date, the deployment and the summary line here.
