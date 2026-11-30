import assert from 'node:assert/strict';
import test from 'node:test';
import {
    createLatestWeeklySummaryHandler,
    createCompanyWeeklySummariesHandler,
} from '../src/services/weekly-summary-handler.ts';
import type { Authenticate } from '../src/services/request-auth.ts';

const userId = '12900000-0000-4000-8000-000000000001';
const otherId = '12900000-0000-4000-8000-000000000002';
const access = { userId, accessToken: 'verified-token' };
const signedIn: Authenticate = async () => ({ ok: true, access });
const signedOut: Authenticate = async () => ({
    ok: false, response: new Response(null, { status: 401 }),
});
const request = (query = '') =>
    new Request(`https://example.test/api/weekly-summary${query}`);
const row = (driverId = userId) => ({
    summary_id: '12900000-0000-4000-8000-000000000003',
    driver_id: driverId,
    week_start: '2026-11-16',
    week_end: '2026-11-22',
    average_score: 0,
    trip_count: 1,
    generated_at: '2026-11-23T06:00:00Z',
});
const mustNotRun = async (): Promise<never> => {
    throw new Error('Unexpected database call');
};

test('signed-out requests never read summaries or check staff', async () => {
    let calls = 0;
    const unexpected = async (): Promise<never> => {
        calls++;
        throw new Error('Unexpected call');
    };
    const latest = createLatestWeeklySummaryHandler(unexpected, signedOut);
    const company = createCompanyWeeklySummariesHandler(
        unexpected, unexpected, signedOut,
    );
    assert.equal((await latest(request())).status, 401);
    assert.equal((await company(request())).status, 401);
    assert.equal(calls, 0);
});

test('latest summary uses verified identity and preserves a real zero', async () => {
    const handler = createLatestWeeklySummaryHandler(async actual => {
        assert.deepEqual(actual, access);
        return row();
    }, signedIn);
    const response = await handler(
        request(`?driverId=${otherId}&userId=${otherId}`),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const body = await response.json();
    assert.equal(body.timeZone, 'America/Toronto');
    assert.equal(body.summary.driverId, userId);
    assert.equal(body.summary.averageScore, 0);
});

test('no generated summary is null, while an empty week retains no score', async () => {
    const missing = createLatestWeeklySummaryHandler(async () => null, signedIn);
    assert.equal((await (await missing(request())).json()).summary, null);
    const empty = createLatestWeeklySummaryHandler(
        async () => ({ ...row(), average_score: null, trip_count: 0 }),
        signedIn,
    );
    const body = await (await empty(request())).json();
    assert.equal(body.summary.averageScore, null);
    assert.equal(body.summary.tripCount, 0);
});

test('wrong owner and malformed stored summaries fail instead of appearing empty', async () => {
    for (const value of [
        row(otherId),
        { ...row(), average_score: null },
        { ...row(), week_end: '2026-11-23' },
    ]) {
        const handler = createLatestWeeklySummaryHandler(async () => value, signedIn);
        assert.equal((await handler(request())).status, 503);
    }
});

test('a driver cannot access company summaries even by adding staff parameters', async () => {
    let reads = 0;
    const handler = createCompanyWeeklySummariesHandler(
        async () => { reads++; return []; },
        async actual => {
            assert.deepEqual(actual, access);
            return false;
        },
        signedIn,
    );
    const response = await handler(
        request(`?driverId=${otherId}&staff=true&role=admin`),
    );
    assert.equal(response.status, 403);
    assert.equal(reads, 0);
});

test('staff can read the selected driver with pagination', async () => {
    const handler = createCompanyWeeklySummariesHandler(
        async (actual, driverId, offset) => {
            assert.deepEqual(actual, access);
            assert.equal(driverId, otherId);
            assert.equal(offset, 50);
            return [row(otherId)];
        },
        async () => true,
        signedIn,
    );
    const response = await handler(request(`?driverId=${otherId}&offset=50`));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.summaries[0].driverId, otherId);
    assert.equal(body.hasMore, false);
    assert.equal(body.nextOffset, null);
});

test('invalid staff query parameters never read summaries', async () => {
    let reads = 0;
    const handler = createCompanyWeeklySummariesHandler(
        async () => { reads++; return []; },
        async () => true,
        signedIn,
    );
    for (const query of [
        '',
        '?driverId=bad',
        `?driverId=${otherId}&offset=-1`,
        `?driverId=${otherId}&offset=1.5`,
        `?driverId=${otherId}&driverId=${userId}`,
    ]) {
        assert.equal((await handler(request(query))).status, 400);
    }
    assert.equal(reads, 0);
});

test('empty staff history returns an empty list', async () => {
    const handler = createCompanyWeeklySummariesHandler(
        async () => [], async () => true, signedIn,
    );
    const response = await handler(request(`?driverId=${otherId}`));
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).summaries, []);
});

test('staff results for another driver are rejected', async () => {
    const handler = createCompanyWeeklySummariesHandler(
        async () => [row()], async () => true, signedIn,
    );
    assert.equal((await handler(request(`?driverId=${otherId}`))).status, 503);
});

test('database and staff-check failures return a private, noncached error', async () => {
    const fail = async (): Promise<never> => {
        throw new Error('private database details');
    };
    const handlers = [
        createLatestWeeklySummaryHandler(fail, signedIn),
        createCompanyWeeklySummariesHandler(mustNotRun, fail, signedIn),
        createCompanyWeeklySummariesHandler(fail, async () => true, signedIn),
    ];
    for (const handler of handlers) {
        const response = await handler(request(`?driverId=${otherId}`));
        assert.equal(response.status, 503);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
        assert.deepEqual(await response.json(), {
            error: 'weekly_summary_unavailable',
        });
    }
});
