import assert from 'node:assert/strict';
import test from 'node:test';
import { SpeedLevels, speedLevelIndex } from '../src/services/speed-levels.ts';
import { TripRoute, UNNAMED_ROAD, type RouteInterval, type RouteSample, type TripRouteSource } from '../src/services/trip-route.ts';
import { toTripRouteResponse } from '../src/services/trip-route-response.ts';

// AB#172. Scoring defaults: 5 km/h tolerance; 80/60/40/0 points from 0/16/30/50 km/h over.
const levels = { toleranceKmh: 5, bands: [{ fromKmh: 0, score: 80 }, { fromKmh: 16, score: 60 },
    { fromKmh: 30, score: 40 }, { fromKmh: 50, score: 0 }] };

test('speed levels follow the saved scoring configuration, labels included', () => {
    const l = new SpeedLevels(levels);
    assert.equal(l.forExcess(5), null);
    assert.deepEqual(l.forExcess(5.1), { index: 0, label: '5–16 km/h over', points: 80 });
    assert.deepEqual(l.forExcess(16), { index: 1, label: '16–30 km/h over', points: 60 });
    assert.deepEqual(l.forExcess(49.9), { index: 2, label: '30–50 km/h over', points: 40 });
    assert.deepEqual(l.forExcess(80), { index: 3, label: '50+ km/h over', points: 0 });
    // A changed table changes the levels; nothing is hardcoded.
    const custom = new SpeedLevels({ toleranceKmh: 10, bands: [{ fromKmh: 0, score: 90 }, { fromKmh: 20, score: 50 }] });
    assert.deepEqual(custom.forExcess(15), { index: 0, label: '10–20 km/h over', points: 90 });
    assert.equal(speedLevelIndex(-3, levels), null);
});

let clock = 0;
/** One reading per second on a straight line heading east; 0.0001° longitude ≈ 8 m here. */
function sample(roadName: string | null, speedKmh: number, speedLimitKmh: number | null, readingScore: number | null): RouteSample {
    const i = clock++;
    return { sampleId: `s${i}`, timeMs: Date.UTC(2026, 10, 24, 17, 0, i), latitude: 43.45, longitude: -80.5 + i * 0.0001,
        speedKmh, speedLimitKmh, roadName, scored: readingScore !== null, readingScore };
}
/** Evaluated one-second intervals between neighbouring readings that both have a score. */
function intervals(samples: readonly RouteSample[]): RouteInterval[] {
    return samples.slice(1).map((s, i) => {
        const a = samples[i]!;
        const score = a.readingScore !== null && s.readingScore !== null ? (a.readingScore + s.readingScore) / 2 : null;
        return { startSampleId: a.sampleId, endSampleId: s.sampleId, durationSeconds: 1, score };
    });
}
function source(samples: RouteSample[], overrides: Partial<TripRouteSource> = {}): TripRouteSource {
    return { tripId: 'trip', status: 'Completed', score: 85, startTime: '2026-11-24T17:00:00Z', endTime: '2026-11-24T17:30:00Z',
        levels, places: { start: { roadName: 'Victoria St S', city: 'Kitchener', province: 'ON' },
            end: { roadName: 'Northfield Dr E', city: 'Waterloo', province: 'ON' } },
        samples, intervals: intervals(samples), ...overrides };
}

test('roads are listed in driving order; unnamed pieces join the next named road', () => {
    clock = 0;
    const samples = [
        sample(null, 40, null, null), sample('Victoria St S', 45, 50, 100), sample('Victoria St S', 50, 50, 100),
        sample(null, 50, null, null), sample('Victoria St S', 50, 50, 100),
        sample('King St W', 60, 50, 80), sample(null, 30, null, null), sample('King St W', 40, 50, 100),
        sample('Victoria St S', 40, 50, 100),
    ];
    const route = TripRoute.from(source(samples));
    assert.equal(route.availability, 'available');
    assert.deepEqual(route.legs.map(l => l.roadName), ['Victoria St S', 'King St W', 'Victoria St S']);
});

test('trailing unnamed pieces become an Unnamed road; start and end fall back to named roads', () => {
    clock = 0;
    const samples = [sample('Hwy 85 N', 90, 100, 100), sample('Hwy 85 N', 90, 100, 100), sample(null, 20, null, null)];
    const route = TripRoute.from(source(samples, { places: { start: null, end: null } }));
    assert.deepEqual(route.legs.map(l => l.roadName), ['Hwy 85 N', UNNAMED_ROAD]);
    assert.deepEqual(route.start, { roadName: 'Hwy 85 N', city: null, province: null, time: '2026-11-24T17:00:00Z' });
    assert.deepEqual(route.end, { roadName: 'Hwy 85 N', city: null, province: null, time: '2026-11-24T17:30:00Z' });
});

test('each road has its distance, limit range, average reading score and time over the limit per level', () => {
    clock = 0;
    const samples = [
        sample('Weber St N', 55, 50, 100), sample('Weber St N', 70, 50, 80), sample('Weber St N', 90, 60, 60),
        sample('Weber St N', 92, 60, 60), sample('Weber St N', 60, 60, null),
    ];
    // The last reading was not part of the score (for example, stopped).
    samples[4]!.scored = false;
    const leg = TripRoute.from(source(samples)).legs[0]!;
    assert.ok(leg.distanceKm > 0.02 && leg.distanceKm < 0.04);
    assert.deepEqual(leg.speedLimitKmh, { min: 50, max: 60 });
    assert.equal(leg.averageReadingScore, 75);
    // s0 is within the tolerance; s1 is 20 over (16–30); s2 and s3 are 30 and 32 over (30–50).
    // Each evaluated second is shared half and half by its two readings, as in scoring.
    assert.deepEqual(leg.overLimit.map(t => [t.level.label, t.seconds]), [['30–50 km/h over', 1.5], ['16–30 km/h over', 1]]);
    assert.equal(leg.overLimitSeconds, 2.5);
});

test('summary: road count, longest roads between start and end, and time over the limit', () => {
    clock = 0;
    const road = (name: string, n: number, speed = 50) => Array.from({ length: n }, () => sample(name, speed, 50, speed > 55 ? 80 : 100));
    const samples = [...road('Victoria St S', 2), ...road('King St W', 6, 62), ...road('Water St N', 2),
        ...road('Conestoga Pkwy', 10), ...road('Hwy 85 N', 8), ...road('Erb St W', 3), ...road('Northfield Dr E', 2)];
    const response = toTripRouteResponse(TripRoute.from(source(samples)));
    assert.equal(response.availability, 'available');
    if (response.availability !== 'available') return;
    assert.deepEqual(response.summary.via, ['King St W', 'Conestoga Pkwy', 'Hwy 85 N']);
    assert.equal(response.summary.moreRoads, 2);
    assert.equal(response.summary.roadCount, 7);
    assert.equal(response.summary.overLimitRoads, 1);
    assert.equal(response.summary.overLimitSeconds, 6);
    assert.deepEqual(response.start, { road: 'Victoria St S', city: 'Kitchener', province: 'ON', time: '2026-11-24T17:00:00Z' });
    assert.deepEqual(response.roads[1]!.overLimit, [{ levelLabel: '5–16 km/h over', points: 80, seconds: 6 }]);
    assert.equal(response.roads[0]!.averageReadingScore, 100);
});

test('only a completed, scored trip with road names has a route', () => {
    clock = 0;
    const samples = [sample('King St W', 50, 50, 100), sample('King St W', 50, 50, 100)];
    for (const [overrides, availability] of [
        [{ status: 'Active' }, 'not_scored'], [{ status: 'Processing' }, 'not_scored'],
        [{ status: 'Invalid' }, 'not_scored'], [{ score: null }, 'not_scored'],
        [{ levels: null }, 'unavailable'],
        [{ samples: samples.map(s => ({ ...s, roadName: null })) }, 'unavailable'],
    ] as const) {
        const response = toTripRouteResponse(TripRoute.from(source(samples, overrides as Partial<TripRouteSource>)));
        assert.deepEqual(response, { tripId: 'trip', availability });
    }
});

test('a road with no scored readings has no average score and no time over the limit', () => {
    clock = 0;
    const samples = [sample('University Ave E', 70, null, null), sample('University Ave E', 70, null, null)];
    const response = toTripRouteResponse(TripRoute.from(source(samples)));
    if (response.availability !== 'available') return assert.fail('Expected a route');
    assert.deepEqual(response.roads[0], { name: 'University Ave E', distanceKm: 0.01,
        speedLimitKmh: null, averageReadingScore: null, overLimit: [] });
});
