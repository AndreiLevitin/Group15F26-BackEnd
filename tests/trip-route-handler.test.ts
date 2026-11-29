import assert from 'node:assert/strict';
import test from 'node:test';
import { TripRouteHandler } from '../src/services/trip-route-handler.ts';
import type { TripRouteReader, TripRouteSource } from '../src/services/trip-route.ts';
import type { TripAccess } from '../src/types/auth.ts';

// AB#172: GET /api/trip-route?tripId=<uuid>
const access: TripAccess = { userId: 'user-a', accessToken: 'token-a' };
const signedIn = async () => ({ ok: true as const, access });
const tripId = '123e4567-e89b-42d3-a456-426614174000';
const request = (query = `tripId=${tripId}`) => new Request(`https://example.test/api/trip-route?${query}`);
const reader = (read: TripRouteReader['read']): TripRouteReader => ({ read });

const stored: TripRouteSource = {
    tripId, status: 'Completed', score: 85, startTime: '2026-11-24T17:00:00Z', endTime: '2026-11-24T17:30:00Z',
    levels: { toleranceKmh: 5, bands: [{ fromKmh: 0, score: 80 }, { fromKmh: 16, score: 60 }] },
    places: { start: { roadName: 'Victoria St S', city: 'Kitchener', province: 'ON' }, end: null },
    samples: [0, 1].map(i => ({ sampleId: `s${i}`, timeMs: i * 1000, latitude: 43.45, longitude: -80.5 + i * 0.0001,
        speedKmh: 50, speedLimitKmh: 50, roadName: 'King St W', scored: true, readingScore: 100 })),
    intervals: [{ startSampleId: 's0', endSampleId: 's1', durationSeconds: 1, score: 100 }],
};

test('rejects missing, malformed and repeated IDs before reading storage', async () => {
    const handler = new TripRouteHandler(reader(async () => assert.fail('Storage should not be read')), signedIn);
    for (const query of ['', 'tripId=bad', `tripId=${tripId}&tripId=${tripId}`]) {
        assert.equal((await handler.GET(request(query))).status, 400);
    }
});

test('an unauthenticated request gets the authenticator response and reads nothing', async () => {
    const denied = new Response(null, { status: 401 });
    const handler = new TripRouteHandler(reader(async () => assert.fail('Storage should not be read')),
        async () => ({ ok: false as const, response: denied }));
    assert.equal(await handler.GET(request()), denied);
});

test('reads as the signed-in caller; a missing or foreign trip is 404', async () => {
    let seen: TripAccess | null = null;
    const handler = new TripRouteHandler(reader(async a => { seen = a; return null; }), signedIn);
    const response = await handler.GET(request());
    assert.equal(response.status, 404);
    assert.deepEqual(seen, access);
});

test('returns the route without caching', async () => {
    const response = await new TripRouteHandler(reader(async () => stored), signedIn).GET(request());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const body = await response.json();
    assert.equal(body.availability, 'available');
    assert.deepEqual(body.start, { road: 'Victoria St S', city: 'Kitchener', province: 'ON', time: '2026-11-24T17:00:00Z' });
    // No stored end place: the last road is shown, without a city.
    assert.deepEqual(body.end, { road: 'King St W', city: null, province: null, time: '2026-11-24T17:30:00Z' });
    assert.deepEqual(body.roads.map((r: { name: string }) => r.name), ['King St W']);
});

test('a trip that is not scored returns only its availability', async () => {
    const response = await new TripRouteHandler(reader(async () => ({ ...stored, status: 'Processing', score: null })), signedIn)
        .GET(request());
    assert.deepEqual(await response.json(), { tripId, availability: 'not_scored' });
});

test('storage failure is 503 without leaking details', async () => {
    const handler = new TripRouteHandler(reader(async () => { throw new Error('secret connection string'); }), signedIn);
    const original = console.error;
    console.error = () => {};
    try {
        const response = await handler.GET(request());
        assert.equal(response.status, 503);
        assert.doesNotMatch(await response.text(), /secret/);
    } finally {
        console.error = original;
    }
});
