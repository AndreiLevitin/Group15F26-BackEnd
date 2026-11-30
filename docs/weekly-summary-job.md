# Weekly summary job — AB#128

## Setup

Apply database/013_weekly_summaries.sql after migrations 001–012.

Set CRON_SECRET in the Vercel project's Production environment before
deploying the job. Keep the value private and out of source control.

GET /api/weekly-summary-job requires:
Authorization: Bearer <CRON_SECRET>

Without CRON_SECRET, or with missing/incorrect authorization, the endpoint
returns 401 and does not generate summaries.

The schedule is Monday at 06:00 UTC: 01:00 in Toronto during standard
time and 02:00 during daylight saving time. Summaries cover the previous
completed Monday–Sunday week in America/Toronto.

## Fixed summaries and late uploads

Each summary reads the stored weekly average available at generation.
Weeks without valid scored trips have trip_count 0 and average_score null.

Once written, a summary is fixed. Running the job again does not
duplicate or replace it.

A trip uploaded after its weekly summary was generated, including an
AB#98 reconnect upload, does not change that summary. The trip remains
stored and can affect score averages; the issued summary stays unchanged.

## Validation

Local handler and SQL tests passed. Live Supabase execution and
production scheduling still need verification.
