# Company view: driver risk groups (AB#123)

Report Section 4: the company sees each driver's risk group (low, medium or
high) and how their score changes over time. Everything is worked out on the
backend from the stored weekly `score_averages` rows (AB#93), so the app
never holds its own copy of the rules. Only company staff (AB#129) can read it.

## Rules

All values live in `riskRules` in `src/services/driver-risk.ts` and are
returned with every response.

| | Rule |
| --- | --- |
| Recent score | Average of the weekly averages in the last 52 weeks, each weighted by its trip count × 0.5^(weeks ago / 4). A week counts half as much 4 weeks (about 30 days) later, so recent driving counts most and an old record fades out. 2 decimals. |
| Risk group | From the recent score shown as a whole number: 85–100 low, 70–84 medium, below 70 high. 84.5 is low; 69.49 is high. No group with fewer than 3 scored trips in the window. |
| Trend | Trip-weighted average of the last 4 weeks (this week included) minus the 4 weeks before. +3 or more improving, −3 or less worsening, otherwise steady. No trend when either half has fewer than 3 trips. |

Weeks are counted on America/Toronto calendar dates (Monday start), the same
as the stored averages, so daylight saving changes cannot move a week.
Excluded and unscored trips are already left out of the stored averages.

## Endpoints

Both need a staff session (`Authorization: Bearer <token>`). Not signed in:
401. Signed in but not staff: 403 `forbidden`, before anything is read.
Read failure: 503 `company_risk_unavailable`.

`GET /api/company-drivers`: every driver with a profile, and any account
with scored trips but no profile yet, riskiest first (high, medium, low, then
no group; lowest recent score first within a group).

```json
{
  "timeZone": "America/Toronto",
  "calculatedAt": "2026-11-29T17:00:00.000Z",
  "rules": { "halfLifeWeeks": 4, "windowWeeks": 52, "minTripsForGroup": 3,
             "lowRiskFrom": 85, "mediumRiskFrom": 70, "trendWeeks": 4,
             "minTripsForTrend": 3, "trendStepPoints": 3 },
  "drivers": [{
    "driverId": "…", "name": "Bo",
    "recentScore": 67.65, "riskGroup": "high",
    "trend": "worsening", "trendChange": -19.33,
    "tripCount": 6, "lastWeekStart": "2026-11-23T05:00:00+00:00"
  }]
}
```

`GET /api/company-driver-scores?driverId=<uuid>`: the same `driver` entry
plus `weeks`, every stored week with a scored trip, oldest first, for the
score-over-time chart: `{ "weekStart", "averageScore", "tripCount" }`.
Missing, malformed or repeated `driverId`: 400 `invalid_request`. No profile
and no trips: 404 `driver_not_found`.

## Database

Run `database/017_company_driver_risk.sql` once in the Supabase SQL editor,
after 014 (AB#129, which creates `company_staff`). Until AB#129 merges, run
`database/stubs/014_company_staff_stub.sql` first instead: it creates the
same table and function, nothing else, and is deleted when AB#129 merges
(the file says how to swap it for the real 014). 017 adds one function,
`company_driver_risk_data(p_since, p_driver_id)`, that answers only company
staff and returns only what the view needs: weekly rows with a scored trip
(driver, week, average, trip count) and each driver's name. No
table policy changes, so staff cannot read emails, licence numbers or the daily
averages directly, and drivers still read only their own rows. It returns
one JSON value from one statement, so no row limit can cut the list short
and a trip finishing mid-read cannot count a week twice.
`tests/company-driver-risk-access.sql` checks this and rolls itself back.

To make an account staff (owner, SQL editor):

```sql
INSERT INTO public.company_staff (user_id)
SELECT id FROM auth.users WHERE email = '<staff account email>';
```

## Known limitations

- `recentScore` has 2 decimals, but the group is set on the whole number,
  so the screen should show it as a whole number (84.5 shows as 85, low).
- A driver whose trips are all old keeps the score and group of those trips;
  `lastWeekStart` shows how old they are.
- Staff accounts with a driver profile appear in the list like any driver.
- The weighting works week by week (a trip on Monday and one on Sunday of the
  same week weigh the same), because it uses the stored weekly rows.
