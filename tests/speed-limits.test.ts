import assert from 'node:assert/strict';
import test from 'node:test';
import { chunkSpeedLimitTrace } from '../src/services/speed-limit-chunks.ts';
import { TomTomMapService, SpeedLimitProviderError } from '../src/services/tomtom-map-service.ts';
import { enrichTripMapData, type MapDataRepository, type TripMapData } from '../src/services/enrich-trip-map-data.ts';
import { loadSpeedLimitConfig } from '../src/config/speed-limit-config.ts';
import type { SampleSpeedLimit, SpeedLimitSample } from '../src/types/speed-limit.ts';
import type { MapService, Place } from '../src/types/map-service.ts';

const point = (i: number, longitude = -80 + i * 0.00001): SpeedLimitSample => ({
    sampleId: `sample-${i}`, recordedAt: new Date(Date.UTC(2026, 10, 11, 12, 0, i)).toISOString(),
    latitude: 43, longitude,
});
const known = (s: SpeedLimitSample): SampleSpeedLimit => ({ sampleId: s.sampleId, speedLimitKmh: 60,
    status: 'available', provider: 'tomtom', fetchedAt: '2026-11-11T12:00:00Z', providerSegmentId: 'road' });
const reply = (count: number, speedLimits: unknown = { value: 60, unit: 'kmph', type: 'Maximum' }) => ({
    route: [{ properties: { id: 'road', speedLimits } }],
    projectedPoints: Array.from({ length: count }, () => ({ properties: { routeIndex: 0, snapResult: 'Matched' } })),
});
function adapter(mock: typeof fetch, maxRequests = 8) {
    return new TomTomMapService({ apiKey: 'secret-test-key', timeoutMs: 1000, maxRequests,
        fetch: mock, now: () => new Date('2026-11-11T12:00:00Z') });
}

test('point cap splits with one overlapping sample and loses no original ID', () => {
    const samples = Array.from({ length: 5001 }, (_, i) => point(i));
    const chunks = chunkSpeedLimitTrace(samples, { maxPoints: 4900, maxDistanceKm: 80, breakDistanceKm: 5 });
    assert.deepEqual(chunks.map(c => c.length), [4900, 102]);
    assert.equal(chunks[0]!.at(-1)!.sampleId, chunks[1]![0]!.sampleId);
    assert.equal(new Set(chunks.flat().map(s => s.sampleId)).size, samples.length);
});

test('distance cap splits even below point cap; obvious GPS gaps are not bridged', () => {
    const samples = Array.from({ length: 100 }, (_, i) => point(i, -80 + i * 0.02));
    const chunks = chunkSpeedLimitTrace(samples, { maxPoints: 4900, maxDistanceKm: 80, breakDistanceKm: 5 });
    assert.ok(chunks.length > 1);
    assert.ok(chunks.every(c => c.length < 100));
    assert.deepEqual(chunkSpeedLimitTrace([point(0), point(1, -79)], { maxPoints: 4900, maxDistanceKm: 80, breakDistanceKm: 5 }).map(c => c.length), [1, 1]);
});

test('maps by routeIndex and sample ID; duplicate timestamps remain separate samples', async () => {
    const samples = [point(0), { ...point(1), recordedAt: point(0).recordedAt }];
    const provider = adapter(async (url, init) => {
        assert.equal(new URL(String(url)).searchParams.get('measurementSystem'), 'metric');
        const body = JSON.parse(init!.body as string);
        assert.deepEqual(body.points[0].geometry.coordinates, [-80, 43]);
        assert.equal(body.points[0].properties.timestamp, samples[0]!.recordedAt);
        return Response.json({ route: [
            { properties: { id: 'missing', speedLimits: null } },
            { properties: { id: 'limit', speedLimits: { value: 50, unit: 'kmph', type: 'Maximum' } } },
        ], projectedPoints: [
            { properties: { routeIndex: 1, snapResult: 'Matched' } },
            { properties: { routeIndex: 0, snapResult: 'Matched' } },
        ] });
    });
    const results = (await provider.matchTrace(samples)).limits;
    assert.deepEqual(results.map(r => [r.sampleId, r.speedLimitKmh, r.status]), [
        ['sample-0', 50, 'available'], ['sample-1', null, 'missing'],
    ]);
    assert.equal(results[0]!.providerSegmentId, 'limit');
    assert.equal(results[0]!.fetchedAt, '2026-11-11T12:00:00.000Z');
});

test('unknown, non-maximum, non-metric and unmatched results never become posted limits', async () => {
    for (const value of [null, { value: 60, unit: 'mph', type: 'Maximum' },
        { value: 60, unit: 'kmph', type: 'Recommended' }, { value: 0, unit: 'kmph', type: 'Maximum' }]) {
        const provider = adapter(async () => Response.json(reply(2, value)));
        assert.ok((await provider.matchTrace([point(0), point(1)])).limits.every(r => r.status === 'missing' && r.speedLimitKmh === null));
    }
    const provider = adapter(async () => Response.json({ route: [], projectedPoints: [
        { properties: { snapResult: 'Unmatched' } }, { properties: { snapResult: 'Unmatched' } },
    ] }));
    assert.ok((await provider.matchTrace([point(0), point(1)])).limits.every(r => r.status === 'unmatched'));
});

test('single points and separated GPS islands do not consume provider requests', async () => {
    const provider = adapter(async () => assert.fail('Must not fetch a single point'));
    assert.deepEqual((await provider.matchTrace([])).limits, []);
    assert.equal((await provider.matchTrace([point(0)])).limits[0]!.status, 'insufficient_trace');
    assert.ok((await provider.matchTrace([point(0), point(1, -79)])).limits.every(r => r.status === 'insufficient_trace'));
});

test('distance/point limit HTTP 400 subdivides with overlap and merges each sample once', async () => {
    let calls = 0;
    const provider = adapter(async (_url, init) => {
        const count = JSON.parse(init!.body as string).points.length;
        calls++;
        return count > 3 ? new Response('{}', { status: 400 }) : Response.json(reply(count));
    });
    const result = (await provider.matchTrace(Array.from({ length: 5 }, (_, i) => point(i)))).limits;
    assert.equal(calls, 3);
    assert.deepEqual(result.map(r => r.sampleId), ['sample-0', 'sample-1', 'sample-2', 'sample-3', 'sample-4']);
});

test('bounded request budget stops subdivision; transient failures are not missing road data', async () => {
    const provider = adapter(async () => new Response('{}', { status: 400 }), 1);
    await assert.rejects(provider.matchTrace([point(0), point(1), point(2)]),
        (e: unknown) => e instanceof SpeedLimitProviderError && e.code === 'request_limit');
    for (const status of [401, 403, 429, 500, 503]) {
        await assert.rejects(adapter(async () => new Response('{}', { status })).matchTrace([point(0), point(1)]), SpeedLimitProviderError);
    }
    await assert.rejects(adapter(async () => { throw new Error('secret-test-key in private URL'); }).matchTrace([point(0), point(1)]),
        (e: unknown) => e instanceof Error && !e.message.includes('secret-test-key') && e.cause === undefined);
});

test('malformed responses fail instead of storing false missing data', async () => {
    const malformed = [null, {}, reply(1), { ...reply(2), route: [] },
        { ...reply(2), projectedPoints: [{ properties: { routeIndex: -1, snapResult: 'Matched' } }, { properties: {} }] }];
    for (const result of malformed) {
        await assert.rejects(adapter(async () => Response.json(result)).matchTrace([point(0), point(1)]), SpeedLimitProviderError);
    }
});

/** A map service whose trace match returns the given limits on road 'road' (King St W). */
function mapService(fetchLimits: (samples: readonly SpeedLimitSample[]) => Promise<SampleSpeedLimit[]>,
    reverseGeocode: MapService['reverseGeocode'] = async () => null): MapService {
    return { name: 'tomtom', reverseGeocode, matchTrace: async samples => ({ limits: await fetchLimits(samples),
        segments: [{ segmentId: 'road', roadName: 'King St W', speedLimitKmh: 60 }] }) };
}

function repository(claim: 'claimed' | 'cached' | 'busy' = 'claimed') {
    const saved: SampleSpeedLimit[][] = [];
    const stored: TripMapData[] = [];
    let released = false;
    const repo: MapDataRepository = {
        readSamples: async () => [point(0), point(1)],
        claim: async () => claim,
        complete: async (_id, _token, data) => { saved.push([...data.limits]); stored.push(data); },
        release: async () => { released = true; },
    };
    return { repo, saved, stored, released: () => released };
}

test('completed enrichment is cached; concurrent request does not duplicate provider calls', async () => {
    const provider = mapService(async () => assert.fail('Provider must not be called'));
    await enrichTripMapData('trip', provider, repository('cached').repo);
    await assert.rejects(enrichTripMapData('trip', provider, repository('busy').repo));
});

test('persists a complete normalized trace once; partial responses and DB/provider failures stay retryable', async () => {
    const successful = repository();
    const provider = mapService(async samples => samples.map(known));
    await enrichTripMapData('trip', provider, successful.repo);
    assert.equal(successful.saved[0]!.length, 2);
    for (const fetchLimits of [async () => [known(point(0))], async () => { throw new Error('provider failed'); }]) {
        const failed = repository();
        await assert.rejects(enrichTripMapData('trip', mapService(fetchLimits), failed.repo));
        assert.equal(failed.saved.length, 0);
        assert.equal(failed.released(), true);
    }
    const failed = repository();
    failed.repo.complete = async () => { throw new Error('Database failure'); };
    await assert.rejects(enrichTripMapData('trip', provider, failed.repo));
    assert.equal(failed.released(), true);
});

test('server configuration is opt-in, validates bounds and requires a key only when enabled', () => {
    assert.equal(loadSpeedLimitConfig({}), null);
    assert.equal(loadSpeedLimitConfig({ TRIP_SPEED_LIMIT_ENRICHMENT_ENABLED: 'false' }), null);
    assert.throws(() => loadSpeedLimitConfig({ TRIP_SPEED_LIMIT_ENRICHMENT_ENABLED: 'true' }));
    assert.throws(() => loadSpeedLimitConfig({ TRIP_SPEED_LIMIT_ENRICHMENT_ENABLED: 'yes' }));
    const env = { TRIP_SPEED_LIMIT_ENRICHMENT_ENABLED: 'true', TOMTOM_API_KEY: 'secret' };
    assert.equal(loadSpeedLimitConfig(env)!.apiKey, 'secret');
    assert.throws(() => loadSpeedLimitConfig({ ...env, TOMTOM_MAX_REQUESTS_PER_TRIP: '100' }));
});

test('invalid GPS samples are retained as invalid_sample without being sent to the provider', async () => {
    const state = repository();
    const invalid = { ...point(2), latitude: 91 };
    state.repo.readSamples = async () => [point(0), invalid, point(1)];
    let received: readonly SpeedLimitSample[] = [];
    await enrichTripMapData('trip', mapService(async samples => {
        received = samples;
        return samples.map(known);
    }), state.repo);
    assert.deepEqual(received.map(s => s.sampleId), ['sample-0', 'sample-1']);
    assert.equal(state.saved[0]!.length, 3);
    assert.equal(state.saved[0]!.find(s => s.sampleId === invalid.sampleId)!.status, 'invalid_sample');
});

test('all-invalid GPS input does not call a provider and still stores explicit exclusions', async () => {
    const state = repository();
    state.repo.readSamples = async () => [{ ...point(0), latitude: 91 }, { ...point(1), recordedAt: 'invalid' }];
    await enrichTripMapData('trip', mapService(async () => assert.fail('No valid trace')), state.repo);
    assert.ok(state.saved[0]!.every(s => s.status === 'invalid_sample' && s.speedLimitKmh === null));
});

test('40,000-point input fails preflight without consuming provider quota, even on repeated attempts', async () => {
    const samples = Array.from({ length: 40000 }, (_, i) => point(i, -80 + i * 0.000001));
    let calls = 0;
    const provider = adapter(async () => { calls++; return Response.json({}); });
    for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(provider.matchTrace(samples), (e: unknown) =>
            e instanceof SpeedLimitProviderError && e.code === 'request_limit' && !e.retryable);
    }
    assert.equal(calls, 0);
});

test('shared chunking has no vendor-specific 5000-point or 100-km limit', () => {
    const samples = Array.from({ length: 6000 }, (_, i) => point(i));
    assert.equal(chunkSpeedLimitTrace(samples, { maxPoints: 10000, maxDistanceKm: 150, breakDistanceKm: 10 }).length, 1);
});

test('HTTP diagnostics distinguish authentication, quota and temporary failures without leaking response data', async () => {
    for (const [status, code, retryable] of [[401, 'authentication_failed', false], [429, 'quota_exceeded', true], [503, 'request_failed', true]] as const) {
        await assert.rejects(adapter(async () => new Response('secret-test-key', { status })).matchTrace([point(0), point(1)]),
            (e: unknown) => e instanceof SpeedLimitProviderError && e.code === code && e.retryable === retryable &&
                e.httpStatus === status && !e.message.includes('secret-test-key'));
    }
});

// AB#172: road names come from the same Snap to Roads call; places from Reverse Geocode.
test('trace match requests road names and returns each referenced segment once', async () => {
    const provider = adapter(async url => {
        assert.match(new URL(String(url)).searchParams.get('fields')!, /address\{roadName\}/);
        return Response.json({ route: [
            { properties: { id: 'a', speedLimits: { value: 50, unit: 'kmph', type: 'Maximum' }, address: { roadName: ' King St W ' } } },
            { properties: { id: 'b', speedLimits: null, address: { roadName: null } } },
            { properties: { id: 'unused', speedLimits: null, address: { roadName: 'Not Driven Rd' } } },
        ], projectedPoints: [
            { properties: { routeIndex: 0, snapResult: 'Matched' } },
            { properties: { routeIndex: 0, snapResult: 'Matched' } },
            { properties: { routeIndex: 1, snapResult: 'Matched' } },
        ] });
    });
    const { limits, segments } = await provider.matchTrace([point(0), point(1), point(2)]);
    assert.deepEqual(limits.map(l => l.providerSegmentId), ['a', 'a', 'b']);
    assert.deepEqual(segments, [
        { segmentId: 'a', roadName: 'King St W', speedLimitKmh: 50 },
        { segmentId: 'b', roadName: null, speedLimitKmh: null },
    ]);
});

test('reverse geocode returns road, city and province code without leaking the key', async () => {
    const provider = adapter(async url => {
        const u = new URL(String(url));
        assert.equal(u.pathname, '/search/2/reverseGeocode/43.4,-80.5.json');
        return Response.json({ addresses: [{ address: { streetName: 'Victoria St S', municipality: 'Kitchener',
            countrySubdivision: 'ON', countrySubdivisionCode: 'ON', countrySubdivisionName: 'Ontario' } }] });
    });
    assert.deepEqual(await provider.reverseGeocode({ latitude: 43.4, longitude: -80.5 }),
        { roadName: 'Victoria St S', city: 'Kitchener', province: 'ON' });
    assert.equal(await adapter(async () => Response.json({ addresses: [] })).reverseGeocode({ latitude: 43, longitude: -80 }), null);
    await assert.rejects(adapter(async () => new Response('secret-test-key', { status: 403 })).reverseGeocode({ latitude: 43, longitude: -80 }),
        (e: unknown) => e instanceof SpeedLimitProviderError && e.code === 'authentication_failed' && !e.message.includes('secret-test-key'));
});

test('enrichment stores segments and start and end places in the same save', async () => {
    const state = repository();
    const looked: number[] = [];
    const place = (city: string): Place => ({ roadName: 'King St W', city, province: 'ON' });
    await enrichTripMapData('trip', mapService(async samples => samples.map(known), async p => {
        looked.push(p.longitude);
        return place(looked.length === 1 ? 'Kitchener' : 'Waterloo');
    }), state.repo);
    assert.deepEqual(looked, [point(0).longitude, point(1).longitude]);
    assert.deepEqual(state.stored[0]!.segments, [{ segmentId: 'road', roadName: 'King St W', speedLimitKmh: 60 }]);
    assert.deepEqual(state.stored[0]!.places, { start: place('Kitchener'), end: place('Waterloo') });
});

test('a failed place lookup leaves the place empty; the trip is still enriched', async () => {
    const state = repository();
    await enrichTripMapData('trip', mapService(async samples => samples.map(known),
        async () => { throw new SpeedLimitProviderError('quota_exceeded', 429); }), state.repo);
    assert.deepEqual(state.stored[0]!.places, { start: null, end: null });
    assert.equal(state.released(), false);
});

test('a sample that refers to an undescribed segment fails instead of losing its road', async () => {
    const state = repository();
    const service: MapService = { name: 'tomtom', reverseGeocode: async () => null,
        matchTrace: async samples => ({ limits: samples.map(known), segments: [] }) };
    await assert.rejects(enrichTripMapData('trip', service, state.repo));
    assert.equal(state.saved.length, 0);
    assert.equal(state.released(), true);
});
