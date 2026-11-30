// AB#213 proving test: road names on a known trip (offline; live run:
// scripts/prove-trip-route-road-names.mjs).
//
// Replays the task-70 test trip (616 GPS points, 12 Sep 2026, Waterloo) and
// the TomTom Snap to Roads response recorded for it (research/task-70),
// through the real TomTomMapService, enrichment use case, scoring and trip
// route. No network and no database: the recorded response stands in for
// TomTom, and an in-memory repository for Supabase.
//
// Run: npm run prove:road-names
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadTripScoringConfig } from '../src/config/trip-scoring-config.ts';
import { enrichTripMapData, type TripMapData } from '../src/services/enrich-trip-map-data.ts';
import { TomTomMapService } from '../src/services/tomtom-map-service.ts';
import { calculateTripDistanceKm } from '../src/services/trip-distance.ts';
import { TripRoute, UNNAMED_ROAD } from '../src/services/trip-route.ts';
import { toTripRouteResponse } from '../src/services/trip-route-response.ts';
import { calculateTripScore } from '../src/services/trip-scoring.ts';
import type { SpeedLimitSample } from '../src/types/speed-limit.ts';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
/** [elapsedMs, latitude, longitude, deviceSpeedKmh] per point sent to TomTom. */
const trace: [number, number, number, number][] = fixture('task-70-trace.json');
/** The recorded response, reduced to the fields the app reads. */
const snapToRoads = fixture('task-70-snap-to-roads.json');

// The trip started at 3:18:04 PM EDT.
const startMs = Date.UTC(2026, 8, 12, 19, 18, 4);
const samples: SpeedLimitSample[] = trace.map(([ms, latitude, longitude], i) => ({
    sampleId: `s${i}`, recordedAt: new Date(startMs + ms).toISOString(), latitude, longitude,
}));
const speedOf = new Map(trace.map(([, , , speed], i) => [`s${i}`, speed]));

/** No place lookups were recorded; these stand in for Reverse Geocode and only prove the wiring. */
const place = (streetName: string) => ({ addresses: [{ address: { streetName, municipality: 'Waterloo',
    countrySubdivision: 'ON', countrySubdivisionCode: 'ON' } }] });

async function enrich(response: unknown): Promise<TripMapData> {
    let saved: TripMapData | null = null;
    let lookups = 0;
    const service = new TomTomMapService({ apiKey: 'fixture', timeoutMs: 1000, maxRequests: 1,
        fetch: async (url, init) => {
            if (String(url).includes('/reverseGeocode/')) {
                return Response.json(place(lookups++ === 0 ? 'Columbia St W' : 'Weber St N'));
            }
            // The whole trace goes in one request, as it did when it was recorded.
            assert.equal(JSON.parse(init!.body as string).points.length, samples.length);
            return Response.json(response);
        } });
    await enrichTripMapData('task-70', service, {
        readSamples: async () => samples,
        claim: async () => 'claimed',
        complete: async (_id, _token, data) => { saved = data; },
        release: async () => assert.fail('Enrichment must not fail'),
    });
    assert.ok(saved);
    return saved;
}

test('AB213 road names on the task-70 trip', async () => {
    const data = await enrich(snapToRoads);

    // 1. Every sample's road segment is stored, with its name when TomTom has one.
    const segments = new Map(data.segments.map(s => [s.segmentId, s]));
    assert.ok(data.limits.every(l => l.providerSegmentId === null || segments.has(l.providerSegmentId)));
    const named = new Set(data.segments.flatMap(s => s.roadName ? [s.roadName] : []));
    assert.deepEqual([...named].sort(), ['Bearinger Rd', 'Columbia St W', 'Fischer Hallman Rd N',
        'Northfield Dr W', 'Weber St N', 'Westmount Rd N']);
    const unnamed = data.segments.filter(s => s.roadName === null).length;
    assert.deepEqual(data.places, {
        start: { roadName: 'Columbia St W', city: 'Waterloo', province: 'ON' },
        end: { roadName: 'Weber St N', city: 'Waterloo', province: 'ON' },
    });

    // 2. Road names do not change speed-limit enrichment (AC 14).
    const withoutNames = await enrich({ ...snapToRoads, route: snapToRoads.route.map(
        (f: { properties: object }) => ({ properties: { ...f.properties, address: undefined } })) });
    assert.deepEqual(withoutNames.limits.map(l => [l.sampleId, l.speedLimitKmh, l.status]),
        data.limits.map(l => [l.sampleId, l.speedLimitKmh, l.status]));

    // 3. Score the trip as the backend does, then build its route from the stored data.
    const config = loadTripScoringConfig({});
    const limitOf = new Map(data.limits.map(l => [l.sampleId, l.speedLimitKmh]));
    const recorded = samples.map(s => ({ sample_id: s.sampleId, trip_id: 'task-70', recorded_at: s.recordedAt,
        latitude: s.latitude, longitude: s.longitude, speed_kmh: speedOf.get(s.sampleId)!,
        road_speed_limit_kmh: limitOf.get(s.sampleId)! }));
    const distanceKm = calculateTripDistanceKm(recorded);
    const scored = calculateTripScore({ tripId: 'task-70', distanceKm, samples: recorded }, config);
    assert.equal(scored.scoringStatus, 'Scored');
    const nameOf = new Map(data.segments.map(s => [s.segmentId, s.roadName]));
    const decisionOf = new Map(scored.sampleDecisions.map(d => [d.sampleId, d]));
    const route = TripRoute.from({
        tripId: 'task-70', status: 'Completed', score: scored.score, startTime: samples[0]!.recordedAt,
        endTime: samples.at(-1)!.recordedAt, levels: config, places: data.places,
        samples: recorded.map(r => {
            const segment = data.limits.find(l => l.sampleId === r.sample_id)!.providerSegmentId;
            const decision = decisionOf.get(r.sample_id)!;
            return { sampleId: r.sample_id, timeMs: Date.parse(r.recorded_at), latitude: r.latitude, longitude: r.longitude,
                speedKmh: r.speed_kmh, speedLimitKmh: r.road_speed_limit_kmh,
                roadName: segment === null ? null : nameOf.get(segment) ?? null,
                scored: decision.status === 'used', readingScore: decision.readingScore };
        }),
        intervals: scored.intervalDecisions,
    });

    // 4. Roads in driving order. Unnamed pieces join the next road; the last ones have none after them.
    assert.equal(route.availability, 'available');
    assert.deepEqual(route.legs.map(l => l.roadName), ['Columbia St W', 'Fischer Hallman Rd N', 'Bearinger Rd',
        'Westmount Rd N', 'Northfield Dr W', 'Weber St N', UNNAMED_ROAD]);

    // 5. The route adds up to the trip: same distance, same time over the limit per level as the score.
    const legKm = route.legs.reduce((sum, l) => sum + l.distanceKm, 0);
    assert.ok(Math.abs(legKm - distanceKm!) < 1e-9, `${legKm} km on roads vs ${distanceKm} km for the trip`);
    const routeTime = new Map<number, number>();
    for (const leg of route.legs) for (const t of leg.overLimit) {
        routeTime.set(t.level.points, (routeTime.get(t.level.points) ?? 0) + t.seconds);
    }
    const scoringTime = new Map(scored.quality.timeByScore.filter(t => t.score !== 100).map(t => [t.score, t.seconds]));
    assert.deepEqual(routeTime, scoringTime);

    const response = toTripRouteResponse(route);
    if (response.availability !== 'available') return assert.fail('Expected a route');
    console.log(`task-70: ${data.segments.length} segments (${unnamed} unnamed), score ${scored.score}, ` +
        `${distanceKm!.toFixed(2)} km, ${response.summary.overLimitSeconds} s over the limit`);
    for (const road of response.roads) {
        const limit = road.speedLimitKmh ? (road.speedLimitKmh.min === road.speedLimitKmh.max ?
            `${road.speedLimitKmh.min}` : `${road.speedLimitKmh.min}–${road.speedLimitKmh.max}`) : '—';
        console.log(`  ${road.name}: ${road.distanceKm} km, limit ${limit} km/h, avg ${road.averageReadingScore ?? '—'}, ` +
            `${road.overLimit.map(o => `${o.levelLabel} ${o.seconds}s`).join(', ') || 'no time over the limit'}`);
    }
});
