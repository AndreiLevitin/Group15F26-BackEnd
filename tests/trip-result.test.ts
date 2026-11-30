import assert from 'node:assert/strict';
import test from 'node:test';
import { createTripResultHandler as createHandler } from '../src/services/trip-result.ts';
import type { StoredTripResult } from '../src/repositories/trip-result-repository.ts';
import type { StoredTripScoringResult} from "../src/repositories/trip-scoring-result-repository.ts";
import type { TripAccess } from '../src/types/auth.ts';
import type { TripStatus } from '../src/types/trip.ts';

const access: TripAccess = { userId: 'user-a', accessToken: 'token-a' };
const signedIn = async () => ({ ok: true as const, access });

// The result-shape tests below run as a signed-in user; auth and ownership
// are covered by the AB#77 tests at the end of this file.
const createTripResultHandler = (find: (tripId: string) => Promise<StoredTripResult | null>) =>
    createHandler((_access, id) => find(id), async () => null, signedIn);

const tripId = '123e4567-e89b-42d3-a456-426614174000';
const request = (query = `tripId=${tripId}`) => new Request(`https://example.test/api/trip-result?${query}`);

test('rejects missing, malformed and repeated IDs before accessing storage', async () => {
    const handler = createTripResultHandler(async () => {
        assert.fail('Storage should not be accessed');
    });
    for (const query of ['', 'tripId=bad', `tripId=${tripId}&tripId=${tripId}`]) {
        assert.equal((await handler(request(query))).status, 400);
    }
});

test('returns 404 for an unknown trip', async () => {
    const handler = createTripResultHandler(async () => null);
    assert.equal((await handler(request())).status, 404);
});

for (const status of ['Active', 'Processing', 'Invalid'] satisfies TripStatus[]) {
    test(`${status} does not expose a numeric score`, async () => {

        const handler = createTripResultHandler(async id => ({ trip_id: id, start_time: '2026-11-09T14:00:00.000Z', end_time: null, status, distance_km: null, trip_score: 87 }));
        const response = await handler(request());
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');

        assert.deepEqual(await response.json(), { tripId, status, score: null, reason: null, startTime: '2026-11-09T14:00:00.000Z', endTime: null, distanceKm: null, durationSeconds: null, scoreBreakdown: null });
    });
}

test('returns stored completed scores including zero on repeated requests', async () => {
    for (const score of [0, 87, 100, null]) {
        const handler = createTripResultHandler(async id => ({ trip_id: id, start_time: '2026-11-09T14:00:00.000Z', end_time: '2026-11-09T14:30:00.000Z', status: 'Completed', distance_km: 12.5, trip_score: score }));
        for (let attempt = 0; attempt < 2; attempt++) {
            assert.deepEqual(await (await handler(request())).json(), {
                tripId, status: 'Completed', score,
                reason: score === null ? 'unscored' : null,

                startTime: '2026-11-09T14:00:00.000Z', endTime: '2026-11-09T14:30:00.000Z',
                distanceKm: 12.5, durationSeconds: 1800, scoreBreakdown: null,
            });
        }
    }
});

test('returns 503 without leaking storage error details', async () => {
    const original = console.error;
    console.error = () => {};
    try {
        const handler = createTripResultHandler(async () => { throw new Error('private storage details'); });
        const response = await handler(request());
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { error: 'trip_lookup_failed' });
    } finally {
        console.error = original;
    }
});


test('returns the trip detail fields with the computed duration', async () => {
    const handler = createTripResultHandler(async id => ({
        trip_id: id,
        start_time: '2026-11-09T09:15:00.000Z',
        end_time: '2026-11-09T09:45:30.000Z',
        status: 'Completed',
        distance_km: 8.75,
        trip_score: 92,
    }));
    const response = await handler(request());
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        tripId, status: 'Completed', score: 92, reason: null,
        startTime: '2026-11-09T09:15:00.000Z',
        endTime: '2026-11-09T09:45:30.000Z',
        distanceKm: 8.75,
        durationSeconds: 1830, scoreBreakdown: null,
    });
});

test('AB#77: rejects a request without a valid session before reading storage', async () => {
    const handler = createHandler(
        async () => assert.fail('Storage should not be accessed'),
        async () => assert.fail('Storage should not be accessed'),
        async () => ({ ok: false as const, response: Response.json({ error: 'unauthorized' }, { status: 401 }) }),
    );
    assert.equal((await handler(request())).status, 401);
});

test('AB#77: reads the trip as the caller, and another account\'s trip is a 404', async () => {
    let seen: TripAccess | undefined;
    const handler = createHandler(async (caller) => { seen = caller; return null; },async () => null, signedIn);
    const response = await handler(request());
    assert.equal(response.status, 404);
    assert.deepEqual(seen, access);
});

// AB#132: the score breakdown. The audit fixture is the stored quality
// record's shape (ScoringQuality in src/services/trip-scoring.ts): the
// evaluated seconds spent at each reading score, highest first.
const createHandlerWithScoring = (
    find: (tripId: string) => Promise<StoredTripResult | null>,
    findScoring: (tripId: string) => Promise<StoredTripScoringResult | null>,
) => createHandler((_access, id) => find(id), findScoring, signedIn);

const scoredTrip = (id: string): StoredTripResult => ({
    trip_id: id,
    start_time: '2026-11-09T14:00:00.000Z',
    end_time: '2026-11-09T14:30:00.000Z',
    status: 'Completed',
    distance_km: 12.5,
    trip_score: 89,
});

// 60 seconds at 100, 25 at 80 and 15 at 60 over 100 evaluated seconds:
// deductions 0, 20 * 25 / 100 = 5 and 40 * 15 / 100 = 6, total 11, and
// 100 - 11 = 89, the fixture's stored score.
const storedAudit: StoredTripScoringResult = {
    speeding_events: 2,
    quality: {
        evaluatedSeconds: 100,
        weightedScore: 8900,
        timeByScore: [
            { score: 100, seconds: 60 },
            { score: 80, seconds: 25 },
            { score: 60, seconds: 15 },
        ],
    },
};

test('AB#132: returns each band\'s deduction with a scored trip', async () => {
    const handler = createHandlerWithScoring(async id => scoredTrip(id), async () => storedAudit);
    const response = await handler(request());
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.score, 89);
    assert.deepEqual(body.scoreBreakdown, {
        speedingEvents: 2,
        evaluatedSeconds: 100,
        totalDeduction: 11,
        bands: [
            { readingScore: 100, seconds: 60, deduction: 0 },
            { readingScore: 80, seconds: 25, deduction: 5 },
            { readingScore: 60, seconds: 15, deduction: 6 },
        ],
    });
});

test('AB#132: a scored trip with no stored audit returns a null breakdown', async () => {
    const handler = createHandlerWithScoring(async id => scoredTrip(id), async () => null);
    const body = await (await handler(request())).json();
    assert.equal(body.score, 89);
    assert.equal(body.scoreBreakdown, null);
});

test('AB#132: a trip scored before band scoring stored no quality and returns a null breakdown', async () => {
    const handler = createHandlerWithScoring(
        async id => scoredTrip(id),
        async () => ({ speeding_events: 3, quality: null }),
    );
    const body = await (await handler(request())).json();
    assert.equal(body.scoreBreakdown, null);
});

test('AB#132: the scoring audit is not read for an unfinished or unscored trip', async () => {
    const findScoring = async (): Promise<StoredTripScoringResult | null> =>
        assert.fail('The scoring audit should not be read');
    for (const trip of [
        { ...scoredTrip(tripId), status: 'Processing' as TripStatus, trip_score: null },
        { ...scoredTrip(tripId), trip_score: null },
    ]) {
        const handler = createHandlerWithScoring(async () => trip, findScoring);
        const body = await (await handler(request())).json();
        assert.equal(body.scoreBreakdown, null);
    }
});

test('AB#132: the scoring audit is not read when the trip is not the caller\'s', async () => {
    const handler = createHandlerWithScoring(
        async () => null,
        async () => assert.fail('The scoring audit should not be read'),
    );
    assert.equal((await handler(request())).status, 404);
});

test('AB#132: a failed scoring audit read returns 503 without leaking storage error details', async () => {
    const original = console.error;
    console.error = () => {};
    try {
        const handler = createHandlerWithScoring(
            async id => scoredTrip(id),
            async () => { throw new Error('private storage details'); },
        );
        const response = await handler(request());
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { error: 'trip_lookup_failed' });
    } finally {
        console.error = original;
    }
});
