# Score alert proving test — AB#159

## Scope

`tests/score-alerts-proving.sql` uses synthetic scoring payloads through the real `save_trip_band_scoring_result` function.
The database stores the trip score, recomputes the average and creates notifications through the actual triggers.

Each scenario uses a separate synthetic account and two scored trips.
The second trip's score is chosen so their average reaches the target value.
The test reads stored averages, comparison state and notification rows directly.

## Scenarios

| Scenario | Previous average | New average | Change alerts | Low-score alerts |
| --- | ---: | ---: | ---: | ---: |
| Unchanged | 80 | 80 | 0 | 0 |
| Below change threshold | 80 | 79 | 0 | 0 |
| Exactly 10% change | 80 | 72 | 0 | 0 |
| Change only | 80 | 71 | 1 | 0 |
| Exactly the low-score floor | 71 | 70 | 0 | 0 |
| Low score only | 70 | 69 | 0 | 1 |
| Both triggers | 80 | 60 | 1 | 1 |
| Increase | 80 | 90 | 1 | 0 |

80 to 71 is an 11.25% decrease.
Exactly 10% does not trigger a change alert.
Exactly 70 does not trigger a low-score alert.
When both conditions apply, one notification of each type is stored.

## Retry checks

After every scenario, the same scoring save is retried and averages are recomputed twice.
The complete notification snapshot must stay identical, including IDs and timestamps.
The script reports a passed result only after all assertions succeed.

## Repeat

Apply the project migrations, including `database/017_score_alerts.sql`, in a disposable test database.
Run the proving SQL as owner with stop-on-error enabled.
It prints eight scenario results and rolls back all test fixtures and objects.

The local PGlite runner also runs:
- score-alerts.sql
- score-averages.sql
- current-score-averages.sql
- score-averages-proving.sql
- band-scoring.sql
- trip-ownership-rls.sql
- weekly-summaries.sql

## Limits

This is a local database proof using synthetic accounts, samples and scoring payloads.
It does not run the GPS scoring algorithm, deployed HTTP endpoints or physical-device notification display.
Live Supabase and phone verification are separate checks.
