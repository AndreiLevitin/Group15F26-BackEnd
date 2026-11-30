# Weekly summary proving test — AB#130

Tested locally using PGlite with migrations 001–014 and synthetic accounts.

| Scenario | Week | Scored trips | Average | Result |
| --- | --- | --- | --- | --- |
| Week with trips | Nov 16–22, 2026 | 2 | 40.00 | Passed |
| Empty week, same driver | Nov 23–29, 2026 | 0 | null | Passed |

The first week includes scores 80 and 0. Excluded and unscored trips,
a trip from the previous week, and another account's trips do not affect
the driver's average.

The empty week contains no trips but still receives a summary.
Repeating generation preserves the stored summaries, including IDs
and timestamps.

All seven local SQL checks passed. The proving script rolls back its
test data.

To repeat, run tests/weekly-summary-proving.sql as owner in a disposable
test database after migrations 001–014, with stop-on-error enabled.

This verifies database generation and stored results. Live Supabase,
Vercel scheduling and the Home screen have not been tested here.
