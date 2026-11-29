# Trip route API — AB#172

Road names and the trip route (Report 6.1.6, Enrich Trip Data). The app shows
a Route card in Trip Details and a Route screen with every road in driving
order (frontend task AB#171).

## Design

| Layer | Code | Responsibility |
|---|---|---|
| View | `src/services/trip-route-response.ts` | Public JSON shape (`TripRouteResponse`) and the mapping to it |
| Handler | `src/services/trip-route-handler.ts` (`TripRouteHandler`) | Authentication, `tripId` check, HTTP codes |
| Domain | `src/services/trip-route.ts` (`TripRoute`, `RouteLeg`) | Groups readings into roads, distance, limits, average score, time over the limit, summary, availability |
| Domain (shared with scoring) | `src/services/speed-levels.ts` | Which speed level a reading falls into, its label, and how interval time is shared — one rule for scoring and route |
| DAO | `src/repositories/trip-route-repository.ts` (`SupabaseTripRouteReader`) | One call to `read_trip_route`; maps rows to domain types |
| Database | `read_trip_route(p_trip_id)` in `database/016_trip_route.sql` | Joins the tables, checks the owner with `auth.uid()` |

The domain depends only on the `TripRouteReader` port; the DAO implements it
and the composition happens in `api/trip-reads.ts`.

### Enrichment (write side)

`enrichTripMapData` (`src/services/enrich-trip-map-data.ts`) uses the
`MapService` interface (`src/types/map-service.ts`), implemented by
`TomTomMapService`:

- `matchTrace` — the existing Snap to Roads call. It now also asks for
  `address{roadName}`, so road names cost no extra request. Returns the
  per-sample speed limits (unchanged) and the road segments they refer to.
- `reverseGeocode` — TomTom Reverse Geocode for the first and last valid GPS
  reading: road, city and province code. Two calls per trip. A failed lookup
  leaves that place empty; the trip is still enriched and scored.

Limits, segments and places are saved in one transaction by
`complete_trip_speed_limits`.

## Storage (`database/016_trip_route.sql`)

- `geocoded_segments (trip_id, segment_id, road_name, speed_limit_kmh, provider)` —
  one row per road segment; `road_name` is null for unnamed pieces. Samples
  refer to it through `trip_sample_speed_limits.provider_segment_id`.
- `trip_places (trip_id, kind 'start'|'end', road_name, city, province, provider)`.
- `complete_trip_speed_limits` now takes `p_segments` and `p_places`.
- `read_trip_route(p_trip_id)` — `SECURITY DEFINER`, executable by
  `authenticated`; returns null for a missing trip or someone else's trip.

**Rollout order:** apply `016` first, then deploy the backend. `016` is safe
while the previous backend is still live: its four-argument save still works
(segments and places default to empty, and the missing-segment check runs only
when segments are sent). Trips enriched by the previous backend have no road
names; their route is `unavailable`.

## GET /api/trip-route?tripId=&lt;uuid&gt;

`Authorization: Bearer <access token>` is required. Responses are `no-store`.

| Status | Body |
|---|---|
| 200 | `TripRouteResponse` (below) |
| 400 | `{ "error": "invalid_request" }` — missing, repeated or malformed `tripId` |
| 401 / 429 / 503 | From authentication, as for every trip endpoint |
| 404 | `{ "error": "trip_not_found" }` — missing, or someone else's trip |
| 503 | `{ "error": "trip_route_failed" }` |

`availability`:

- `available` — completed, scored trip with road names. Only then are
  `start`, `end`, `summary` and `roads` present.
- `not_scored` — Active, Processing, Invalid, or completed without a score.
  The app shows the route placeholder.
- `unavailable` — scored, but no road names were stored (map service
  unavailable, or the trip predates AB#172). The app shows 'Not available'.

```json
{
  "tripId": "123e4567-e89b-42d3-a456-426614174000",
  "availability": "available",
  "start": { "road": "Columbia St W", "city": "Waterloo", "province": "ON", "time": "2026-09-12T19:18:04.000Z" },
  "end":   { "road": "Weber St N", "city": "Waterloo", "province": "ON", "time": "2026-09-12T19:29:06.000Z" },
  "summary": { "roadCount": 7, "via": ["Fischer Hallman Rd N", "Bearinger Rd", "Northfield Dr W"],
               "moreRoads": 1, "overLimitRoads": 5, "overLimitSeconds": 165 },
  "roads": [
    { "name": "Bearinger Rd", "distanceKm": 1.18, "speedLimitKmh": { "min": 60, "max": 60 },
      "averageReadingScore": 82,
      "overLimit": [ { "levelLabel": "16–30 km/h over", "points": 60, "seconds": 20 },
                     { "levelLabel": "5–16 km/h over",  "points": 80, "seconds": 22 } ] }
  ]
}
```

Field rules:

- `roads` are in driving order. Driving the same road again later is a new
  entry. Unnamed pieces join the next named road; if none follows, they are
  `"Unnamed road"`.
- `distanceKm`: GPS distance on that road (2 decimals). The roads add up to
  the trip distance.
- `speedLimitKmh`: lowest and highest posted limit on the road (equal when it
  does not change); null when none is known.
- `averageReadingScore`: mean score of the road's scored readings (1 decimal),
  **only for choosing the road's colour** with the trip score bands. Not a
  "road score" and not time-weighted like the trip score. Null = not
  evaluated (grey).
- `overLimit`: time at each speed level, highest level first. `levelLabel`
  and `points` come from the scoring configuration saved with the trip's
  score, so changing the scoring table does not relabel old trips. The app
  colours each chip by `points` with the same score bands.
- `summary.via`: up to three of the longest roads between the start and end
  roads, in driving order; `moreRoads` counts the other roads between them.
- `start` / `end`: stored place; when the lookup gave nothing, `road` is the
  first / last named road and `city` / `province` are null.

## Checks

- Unit tests: `node --test tests/*.test.ts` (`trip-route.test.ts`,
  `trip-route-handler.test.ts`, `speed-limits.test.ts`).
- Proving test on the task-70 trip: `npm run prove:road-names` — replays the
  recorded TomTom response; checks stored names, that names do not change
  speed limits, and that route distance and time over the limit match the
  score.
