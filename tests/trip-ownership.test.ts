// AB#77: trips belong to the signed-in account; identity comes only from a
// verified access token.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAuthenticator, type Authenticate } from '../src/services/request-auth.ts';
import { createStartTripHandler } from '../src/services/start-trip.ts';
import { createUploadTripSamplesHandler } from '../src/services/upload-trip-samples.ts';
import { createEndTripHandler } from '../src/services/end-trip.ts';
import { createRefreshSessionHandler } from '../src/services/auth.ts';
import type { TripSampleRow, UserTripRepository } from '../src/repositories/user-trip-repository.ts';
import type { AuthResult, TripAccess } from '../src/types/auth.ts';
import { AuthRateLimitedError } from '../src/types/auth-errors.ts';
import type { Trip } from '../src/types/trip.ts';

const tripId = '123e4567-e89b-42d3-a456-426614174000';
const userA: TripAccess = { userId: 'user-a', accessToken: 'token-a' };
const activeTrip: Trip = {
    trip_id: tripId, start_time: '2026-11-13T10:00:00.000Z', end_time: null,
    status: 'Active', distance_km: null, trip_score: null, permission_level: null,
};
const sample = { timestamp: '2026-11-13T10:00:01.000Z', speed: 50, acceleration: 0.1, latitude: 43, longitude: -80 };

const post = (path: string, body?: unknown, token?: string) => new Request(`https://example.test${path}`, {
    method: 'POST',
    headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const asUserA: Authenticate = async () => ({ ok: true, access: userA });
const denied: Authenticate = async () => ({
    ok: false, response: Response.json({ error: 'unauthorized' }, { status: 401 }),
});

function quietly<T>(run: () => Promise<T>): Promise<T> {
    const original = console.error;
    console.error = () => {};
    return run().finally(() => { console.error = original; });
}

// Token verification

test('missing, malformed or non-Bearer Authorization headers are 401 without calling Auth', async () => {
    const authenticate = createAuthenticator(async () => assert.fail('Auth should not be called'));
    for (const header of [undefined, '', 'Bearer', 'Bearer ', 'Basic abc', 'bearer token-a', 'Bearer a b']) {
        const request = new Request('https://example.test/api/start-trip', {
            method: 'POST', headers: header === undefined ? {} : { Authorization: header },
        });
        const result = await authenticate(request);
        assert.equal(result.ok, false);
        if (!result.ok) {
            assert.equal(result.response.status, 401);
            assert.equal(result.response.headers.get('WWW-Authenticate'), 'Bearer');
            assert.equal((await result.response.json()).error, 'unauthorized');
        }
    }
});

test('an invalid or expired token is 401', async () => {
    const result = await createAuthenticator(async () => null)(post('/x', undefined, 'expired'));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.response.status, 401);
});

test('the user ID comes from the verified token only', async () => {
    let verified: string | undefined;
    const authenticate = createAuthenticator(async token => { verified = token; return { id: 'user-a' }; });
    const result = await authenticate(post('/x', { userId: 'user-b' }, 'token-a'));
    assert.equal(verified, 'token-a');
    assert.deepEqual(result, { ok: true, access: { userId: 'user-a', accessToken: 'token-a' } });
});

test('an Auth rate limit is 429 with Retry-After, not 401, so the client does not refresh or sign out', async () => {
    const result = await createAuthenticator(async () => { throw new AuthRateLimitedError(); })(
        post('/x', undefined, 'token-a'));
    assert.equal(result.ok, false);
    if (!result.ok) {
        assert.equal(result.response.status, 429);
        assert.equal(result.response.headers.get('Retry-After'), '5');
        assert.equal((await result.response.json()).error, 'rate_limited');
    }
});

test('a rate-limited refresh is 429, not invalid_refresh_token', async () => {
    const handler = createRefreshSessionHandler(async () => ({ ok: false, reason: 'rate_limited' }));
    const response = await handler(post('/api/refresh-session', { refreshToken: 'refresh-1' }));
    assert.equal(response.status, 429);
    assert.equal((await response.json()).error, 'rate_limited');
});

test('Auth being unreachable is 503, not 401', async () => {
    const result = await quietly(() =>
        createAuthenticator(async () => { throw new Error('network'); })(post('/x', undefined, 'token-a')));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.response.status, 503);
});

// Every trip endpoint requires a session
const untouched: UserTripRepository = {
    findActiveTrip: async () => assert.fail('storage should not be accessed'),
    findPreviousTripEnd: async () => assert.fail('storage should not be accessed'),
    createActiveTrip: async () => assert.fail('storage should not be accessed'),
    findTrip: async () => assert.fail('storage should not be accessed'),
    replaceSamples: async () => assert.fail('storage should not be accessed'),
};
const consentGiven = { findConsent: async () => '2026-11-13T09:00:00.000Z' };
const consentUntouched = { findConsent: async () => assert.fail('consent should not be read') };

test('start, upload and end all reject an unauthenticated request before touching storage', async () => {
    const handlers = [
        createStartTripHandler(denied, untouched, consentUntouched)(post('/api/start-trip')),
        createUploadTripSamplesHandler(denied, untouched)(post('/api/upload-trip-samples', { tripId, samples: [sample] })),
        createEndTripHandler(denied, untouched, async () => assert.fail('scoring should not run'))(post('/api/end-trip', { tripId })),
    ];
    for (const response of await Promise.all(handlers)) assert.equal(response.status, 401);
});

// Start

test('start creates the trip for the caller and ignores any userId in the body', async () => {
    const created: { caller: TripAccess; level: string }[] = [];
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async (caller, level) => { created.push({ caller, level }); return activeTrip; },
    }, consentGiven);
    const response = await handler(post('/api/start-trip', { userId: 'user-b', permission_level: 'foreground' }));
    assert.equal(response.status, 201);
    assert.deepEqual(created, [{ caller: userA, level: 'foreground' }]);
});

test('start returns the caller\'s existing active trip as 409', async () => {
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => activeTrip,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async () => assert.fail('must not create a second active trip'),
    }, consentGiven);
    const response = await handler(post('/api/start-trip'));
    assert.equal(response.status, 409);
    assert.equal((await response.json()).trip.trip_id, tripId);
});

test('start resolves a concurrent-start race to the winning active trip', async () => {
    let lookups = 0;
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => (lookups++ === 0 ? null : activeTrip),
        findPreviousTripEnd: async () => null,
        createActiveTrip: async () => null,
    }, consentGiven);
    assert.equal((await handler(post('/api/start-trip', {permission_level: 'foreground'}))).status, 409);
});

// Start: permission level (AB#207)

test('start stores the permission level sent with the request', async () => {
    const created: { caller: TripAccess; level: string }[] = [];
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async (caller, level) => { created.push({ caller, level }); return { ...activeTrip, permission_level: 'background' }; },
    }, consentGiven);
    const response = await handler(post('/api/start-trip', { permission_level: 'background' }));
    assert.equal(response.status, 201);
    assert.deepEqual(created, [{ caller: userA, level: 'background' }]);
    assert.equal((await response.json()).trip.permission_level, 'background');
});

test('start refuses a request with no permission level and creates nothing', async () => {
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async () => assert.fail('must not create a trip without a permission level'),
    }, consentGiven);
    const response = await handler(post('/api/start-trip', {}));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'permission_level_required');
});

test('start refuses a permission level it does not know and creates nothing', async () => {
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async () => assert.fail('must not create a trip for an unknown permission level'),
    }, consentGiven);
    const response = await handler(post('/api/start-trip', { permission_level: 'always' }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'permission_level_required');
});

test('start refuses a body that is not JSON and creates nothing', async () => {
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async () => assert.fail('must not create a trip for an unreadable body'),
    }, consentGiven);
    const request = new Request('https://example.test/api/start-trip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
        body: 'not json',
    });
    const response = await handler(request);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'permission_level_required');
});

// Start: refused permission levels (AB#221)

test('start refuses a denied permission level and creates nothing', async () => {
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async () => assert.fail('must not create a trip for a denied permission level'),
    }, consentGiven);
    const response = await handler(post('/api/start-trip', { permission_level: 'denied' }));
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, 'permission_level_insufficient');
});

test('start refuses an approximate permission level and creates nothing', async () => {
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async () => assert.fail('must not create a trip for an approximate permission level'),
    }, consentGiven);
    const response = await handler(post('/api/start-trip', { permission_level: 'approximate' }));
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, 'permission_level_insufficient');
});

test('start answers an existing active trip before refusing a denied level', async () => {
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => activeTrip,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async () => assert.fail('must not create a second active trip'),
    }, consentGiven);
    const response = await handler(post('/api/start-trip', { permission_level: 'denied' }));
    assert.equal(response.status, 409);
    assert.equal((await response.json()).trip.trip_id, tripId);
});

// Start: recorded start time (AB#118)

test('start stores the recorded start time sent with the request', async () => {
    const created: { caller: TripAccess; level: string; startedAt: string | undefined }[] = [];
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async (caller, level, startedAt) => { created.push({ caller, level, startedAt }); return activeTrip; },
    }, consentGiven);
    const response = await handler(post('/api/start-trip', { permission_level: 'foreground', start_time: '2026-11-13T09:58:00.000Z' }));
    assert.equal(response.status, 201);
    assert.deepEqual(created, [{ caller: userA, level: 'foreground', startedAt: '2026-11-13T09:58:00.000Z' }]);
});

test('start refuses a recorded start time it cannot parse and creates nothing', async () => {
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async () => assert.fail('must not create a trip for an unparseable start time'),
    }, consentGiven);
    const response = await handler(post('/api/start-trip', { permission_level: 'foreground', start_time: 'not a time' }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'invalid_start_time');
});

test('start refuses a recorded start time in the future and creates nothing', async () => {
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async () => assert.fail('must not create a trip for a future start time'),
    }, consentGiven);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const response = await handler(post('/api/start-trip', { permission_level: 'foreground', start_time: future }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'invalid_start_time');
});

test('start with no recorded start time creates the trip as before', async () => {
    const created: { caller: TripAccess; level: string; startedAt: string | undefined }[] = [];
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async (caller, level, startedAt) => { created.push({ caller, level, startedAt }); return activeTrip; },
    }, consentGiven);
    const response = await handler(post('/api/start-trip', { permission_level: 'foreground' }));
    assert.equal(response.status, 201);
    assert.deepEqual(created, [{ caller: userA, level: 'foreground', startedAt: undefined }]);
});

// Start: recorded start lower bound (AB#118)

test('start refuses a recorded start before the previous trip end and creates nothing', async () => {
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => '2026-11-13T09:59:00.000Z',
        createActiveTrip: async () => assert.fail('must not create a trip starting before the previous trip ended'),
    }, consentGiven);
    const response = await handler(post('/api/start-trip', { permission_level: 'foreground', start_time: '2026-11-13T09:58:00.000Z' }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'invalid_start_time');
});

test('start accepts a recorded start at or after the previous trip end', async () => {
    for (const startTime of ['2026-11-13T09:59:00.000Z', '2026-11-13T10:05:00.000Z']) {
        const created: { caller: TripAccess; level: string; startedAt: string | undefined }[] = [];
        const handler = createStartTripHandler(asUserA, {
            findActiveTrip: async () => null,
            findPreviousTripEnd: async () => '2026-11-13T09:59:00.000Z',
            createActiveTrip: async (caller, level, startedAt) => { created.push({ caller, level, startedAt }); return activeTrip; },
        }, consentGiven);
        const response = await handler(post('/api/start-trip', { permission_level: 'foreground', start_time: startTime }));
        assert.equal(response.status, 201);
        assert.deepEqual(created, [{ caller: userA, level: 'foreground', startedAt: startTime }]);
    }
});

// Start: demo start (AB#222)

test('start accepts a demo start before the previous trip end without reading it', async () => {
    const created: { caller: TripAccess; level: string; startedAt: string | undefined }[] = [];
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => assert.fail('a demo start is not bounded by the previous trip end'),
        createActiveTrip: async (caller, level, startedAt) => { created.push({ caller, level, startedAt }); return activeTrip; },
    }, consentGiven);
    const response = await handler(post('/api/start-trip',
        { permission_level: 'foreground', start_time: '2026-11-13T09:58:00.000Z', demo: true }));
    assert.equal(response.status, 201);
    assert.deepEqual(created, [{ caller: userA, level: 'foreground', startedAt: '2026-11-13T09:58:00.000Z' }]);
});

test('start still refuses a demo start in the future and creates nothing', async () => {
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async () => assert.fail('must not create a demo trip in the future'),
    }, consentGiven);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const response = await handler(post('/api/start-trip', { permission_level: 'foreground', start_time: future, demo: true }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'invalid_start_time');
});

test('start keeps the previous-end bound unless demo is exactly true', async () => {
    for (const demo of ['true', 1, false]) {
        const handler = createStartTripHandler(asUserA, {
            findActiveTrip: async () => null,
            findPreviousTripEnd: async () => '2026-11-13T09:59:00.000Z',
            createActiveTrip: async () => assert.fail('must not create a trip starting before the previous trip ended'),
        }, consentGiven);
        const response = await handler(post('/api/start-trip',
            { permission_level: 'foreground', start_time: '2026-11-13T09:58:00.000Z', demo }));
        assert.equal(response.status, 400);
    }
});

test('start accepts an old recorded start when no previous trip has ended', async () => {
    const created: { caller: TripAccess; level: string; startedAt: string | undefined }[] = [];
    const handler = createStartTripHandler(asUserA, {
        findActiveTrip: async () => null,
        findPreviousTripEnd: async () => null,
        createActiveTrip: async (caller, level, startedAt) => { created.push({ caller, level, startedAt }); return activeTrip; },
    }, consentGiven);
    const response = await handler(post('/api/start-trip', { permission_level: 'foreground', start_time: '2026-11-10T09:58:00.000Z' }));
    assert.equal(response.status, 201);
    assert.deepEqual(created, [{ caller: userA, level: 'foreground', startedAt: '2026-11-10T09:58:00.000Z' }]);
});

// Upload

test('upload to another account\'s trip is 404 and stores nothing', async () => {
    const handler = createUploadTripSamplesHandler(asUserA, {
        findTrip: async () => null,
        replaceSamples: async () => assert.fail('must not store samples'),
    });
    const response = await handler(post('/api/upload-trip-samples', { tripId, samples: [sample] }));
    assert.equal(response.status, 404);
});

test('upload stores mapped rows as the caller', async () => {
    const stored: { caller: TripAccess; rows: TripSampleRow[] }[] = [];
    const handler = createUploadTripSamplesHandler(asUserA, {
        findTrip: async () => activeTrip,
        replaceSamples: async (caller, _id, rows) => { stored.push({ caller, rows }); },
    });
    const response = await handler(post('/api/upload-trip-samples', { tripId, samples: [sample] }));
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { trip_id: tripId, inserted: 1 });
    assert.deepEqual(stored, [{ caller: userA, rows: [{
        trip_id: tripId, recorded_at: sample.timestamp, speed_kmh: 50,
        acceleration: 0.1, latitude: 43, longitude: -80,
    }] }]);
});

test('upload keeps the existing validation and ended-trip rules', async () => {
    const handler = createUploadTripSamplesHandler(asUserA, {
        findTrip: async () => ({ ...activeTrip, status: 'Processing' }),
        replaceSamples: async () => assert.fail('must not store samples'),
    });
    assert.equal((await handler(post('/api/upload-trip-samples', { tripId: 'bad', samples: [sample] }))).status, 400);
    assert.equal((await handler(post('/api/upload-trip-samples', { tripId, samples: [] }))).status, 400);
    assert.equal((await handler(post('/api/upload-trip-samples', { tripId, samples: [sample] }))).status, 409);
});

// End

test('end refuses another account\'s trip without running scoring', async () => {
    const handler = createEndTripHandler(asUserA, { findTrip: async () => null },
        async () => assert.fail('scoring must not run for a trip the caller does not own'));
    assert.equal((await handler(post('/api/end-trip', { tripId }))).status, 404);
});

test('end runs scoring for the caller\'s own trip', async () => {
    const completed: string[] = [];
    const handler = createEndTripHandler(asUserA, { findTrip: async () => activeTrip }, async id => {
        completed.push(id);
        return { kind: 'Completed', trip: { ...activeTrip, status: 'Completed', trip_score: 90 } };
    });
    const response = await handler(post('/api/end-trip', { tripId }));
    assert.equal(response.status, 200);
    assert.deepEqual(completed, [tripId]);
});

// End: recorded end time (AB#118)

test('end passes the recorded end time to completion', async () => {
    const completed: [string, string | undefined][] = [];
    const handler = createEndTripHandler(asUserA, { findTrip: async () => activeTrip }, async (id, endedAt) => {
        completed.push([id, endedAt]);
        return { kind: 'Completed', trip: { ...activeTrip, status: 'Completed', trip_score: 90 } };
    });
    const response = await handler(post('/api/end-trip', { tripId, endTime: '2026-11-13T10:30:00.000Z' }));
    assert.equal(response.status, 200);
    assert.deepEqual(completed, [[tripId, '2026-11-13T10:30:00.000Z']]);
});

test('end refuses a recorded end time it cannot parse and does not complete', async () => {
    const handler = createEndTripHandler(asUserA, { findTrip: async () => activeTrip },
        async () => assert.fail('completion must not run for an unparseable end time'));
    const response = await handler(post('/api/end-trip', { tripId, endTime: 'not a time' }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'invalid_request');
});

test('end refuses a recorded end time before the trip start and does not complete', async () => {
    const handler = createEndTripHandler(asUserA, { findTrip: async () => activeTrip },
        async () => assert.fail('completion must not run for an end before the trip start'));
    const response = await handler(post('/api/end-trip', { tripId, endTime: '2026-11-13T09:00:00.000Z' }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'invalid_request');
});

test('end with no recorded end time completes as before', async () => {
    const completed: [string, string | undefined][] = [];
    const handler = createEndTripHandler(asUserA, { findTrip: async () => activeTrip }, async (id, endedAt) => {
        completed.push([id, endedAt]);
        return { kind: 'Completed', trip: { ...activeTrip, status: 'Completed', trip_score: 90 } };
    });
    const response = await handler(post('/api/end-trip', { tripId }));
    assert.equal(response.status, 200);
    assert.deepEqual(completed, [[tripId, undefined]]);
});

// Refresh

const session = (token: string): AuthResult => ({
    ok: true,
    auth: {
        user: { id: 'user-a', email: 'a@example.com' },
        session: { accessToken: token, refreshToken: 'refresh-2', expiresAt: 1_900_000_000 },
    },
});

test('refresh exchanges a refresh token for a new session', async () => {
    const handler = createRefreshSessionHandler(async token => {
        assert.equal(token, 'refresh-1');
        return session('access-2');
    });
    const response = await handler(post('/api/refresh-session', { refreshToken: 'refresh-1' }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).session.accessToken, 'access-2');
});

test('refresh rejects a missing body field and an unusable token', async () => {
    const neverCalled = createRefreshSessionHandler(async () => assert.fail('Auth should not be called'));
    for (const body of [undefined, {}, { refreshToken: '' }, { refreshToken: 5 }]) {
        assert.equal((await neverCalled(post('/api/refresh-session', body))).status, 400);
    }
    const revoked = createRefreshSessionHandler(async () => ({ ok: false, reason: 'invalid_refresh_token' }));
    const response = await revoked(post('/api/refresh-session', { refreshToken: 'used' }));
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, 'invalid_refresh_token');
});
