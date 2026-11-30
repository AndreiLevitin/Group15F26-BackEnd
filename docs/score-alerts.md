# Score alerts — AB#156 / decision AB#157

## Rules

- Default window: today and the preceding 29 calendar dates in America/Toronto.
- Only Completed, scored, non-excluded trips count.
- Low-score alert: the average enters the band below 70. Exactly 70 does not qualify. The first valid average below 70 also qualifies.
- Significant-change alert: a relative increase or decrease strictly greater than 10%, compared with the previous stored value of the same average before recomputation.
- Formula: `(new - previous) * 100 / previous`. Example: 80 to 71 is an 11.25% drop. Exactly 10% does not qualify.
- No scored trips means a null average and no alert. Zero is a valid score. Percentage comparison is skipped when the previous average is missing or zero.
- Repeated recomputation does not duplicate alerts. Staying below the floor does not repeatedly create low-score alerts; recovering and crossing below it again does.
- Both alert types are stored when both conditions apply.
- Alerts, comparison state and average changes commit or roll back together.

## Configuration

Defaults are defined in `src/config/score-alert-config.ts`.

| Backend environment variable | Default | Allowed values |
| --- | --- | --- |
| SCORE_ALERT_WINDOW_DAYS | 30 | Integer 1–365 |
| SCORE_ALERT_CHANGE_PERCENT | 10 | Finite number greater than zero |
| SCORE_ALERT_LOW_SCORE_FLOOR | 70 | Finite number 0–100 |

Missing overrides use defaults. Invalid overrides fail validation.
The backend synchronizes settings before trip creation, transition to Processing, score storage and average/alert reads.
Only the service role can change database settings.

Changed settings establish a fresh baseline on the next recomputation without creating alerts from the configuration change itself.
Migration 017 initializes existing accounts without historical notifications.

## API

Both endpoints require the signed-in driver's bearer token.
Identity comes from the verified session.

- GET `/api/score-alerts`: returns `{ alerts: [...] }`, up to 50 newest alerts. Refreshes stale averages first. No alerts returns an empty array.
- POST `/api/read-score-alert`: accepts `{ "alertId": "<uuid>" }` and returns `{ alertId, read: true }`. Repeated calls preserve the original read timestamp.
- Missing or other-account alerts return 404. Invalid mark-read bodies return 400. Storage failures return a generic 503.
- Responses are not cached. Database policies protect reads; the mark-read function checks ownership.

## Deployment and testing

Apply `database/017_score_alerts.sql` after the existing project migrations, before deploying the backend code that calls it.
Optional environment overrides belong on the backend deployment.

`tests/score-alerts.sql` runs as owner in a disposable test database and rolls back its fixtures.
It covers thresholds, retries, empty/zero scores, rolling-window eligibility, atomic rollback, account isolation and configuration overrides.

The score-alert SQL test and six existing SQL test files passed locally.
Targeted handler, configuration and upload integration tests passed.
Live Supabase, deployed endpoints and mobile notification display have not yet been verified.
Frontend display is separate work.
