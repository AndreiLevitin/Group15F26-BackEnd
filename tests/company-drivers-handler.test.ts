import assert from 'node:assert/strict';
import test from 'node:test';
import {
    CompanyAccessDenied,
    createCompanyDriverScoresHandler,
    createCompanyDriversHandler,
    type CompanyRiskDependencies,
} from '../src/services/company-drivers-handler.ts';
import type { Authenticate } from '../src/services/request-auth.ts';

// AB#123: only company staff get the company view, and its figures come
// from the stored weekly averages.
const staffId = '12300000-0000-4000-8000-000000000001';
const driverA = '12300000-0000-4000-8000-00000000000a';
const driverB = '12300000-0000-4000-8000-00000000000b';
const driverC = '12300000-0000-4000-8000-00000000000c';
const access = { userId: staffId, accessToken: 'verified-token' };
const signedIn: Authenticate = async () => ({ ok: true, access });
const signedOut: Authenticate = async () => ({
    ok: false, response: Response.json({ error: 'unauthorized' }, { status: 401 }),
});
// Wednesday 25 Nov 2026, noon in Toronto; this week's Monday is 23 Nov.
const now = () => Date.parse('2026-11-25T12:00:00-05:00');
const weekRow = (driver: string, weekStart: string, score: number, trips: number) =>
    ({ driver_id: driver, period_start: weekStart, average_score: score, trip_count: trips });
const profile = (id: string, name: string) => ({ user_id: id, name });
const list = new Request('https://example.test/api/company-drivers');
const scores = (query: string) => new Request(`https://example.test/api/company-driver-scores${query}`);
const mustNotRun = async (): Promise<never> => { throw new Error('Unexpected read'); };

type Stored = { weeks?: unknown[]; profiles?: unknown[]; seen?: unknown[] };
function deps(stored: Stored = {}, overrides: Partial<CompanyRiskDependencies> = {}): CompanyRiskDependencies {
    return {
        authenticate: signedIn,
        isStaff: async () => true,
        findRiskData: async (_caller, filter) => {
            stored.seen?.push(filter);
            return { weeks: stored.weeks ?? [], profiles: stored.profiles ?? [] };
        },
        now,
        ...overrides,
    };
}

const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
    const original = console.error;
    console.error = () => {};
    try { return await run(); } finally { console.error = original; }
};

test('signed-out requests are refused before any staff check or read', async () => {
    const d = deps({}, { authenticate: signedOut, isStaff: mustNotRun, findRiskData: mustNotRun });
    assert.equal((await createCompanyDriversHandler(d)(list)).status, 401);
    assert.equal((await createCompanyDriverScoresHandler(d)(scores(`?driverId=${driverA}`))).status, 401);
});

test('a driver who is not staff gets 403 and nothing is read, whatever they add to the request', async () => {
    let checked: unknown;
    const d = deps({}, {
        isStaff: async caller => { checked = caller; return false; },
        findRiskData: mustNotRun,
    });
    const listed = await createCompanyDriversHandler(d)(new Request('https://example.test/api/company-drivers?staff=true'));
    assert.equal(listed.status, 403);
    assert.deepEqual(await listed.json(), { error: 'forbidden' });
    assert.deepEqual(checked, access);
    assert.equal((await createCompanyDriverScoresHandler(d)(scores(`?driverId=${driverA}&role=admin`))).status, 403);
    // Not even told whether the request was well formed.
    assert.equal((await createCompanyDriverScoresHandler(d)(scores('?driverId=bad'))).status, 403);
});

test('staff see every driver, riskiest first, with groups and trends from the stored weeks', async () => {
    const seen: unknown[] = [];
    const handler = createCompanyDriversHandler(deps({
        seen,
        weeks: [
            // A: 3 trips, low risk.
            weekRow(driverA, '2026-11-23T05:00:00+00:00', 92, 3),
            // B: high risk this month, after a better month before: worsening.
            weekRow(driverB, '2026-11-23T05:00:00+00:00', 62, 1),
            weekRow(driverB, '2026-10-26T04:00:00+00:00', 80, 3),
            weekRow(driverB, '2026-11-16T05:00:00+00:00', 60, 2),
            // An account with trips but no profile yet.
            weekRow(driverC, '2026-11-16T05:00:00+00:00', 75, 4),
        ],
        profiles: [profile(driverA, 'Ada'), profile(driverB, 'Bo'), profile(staffId, 'Sam')],
    }));
    const response = await handler(list);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const body = await response.json();
    assert.equal(body.timeZone, 'America/Toronto');
    assert.equal(body.rules.lowRiskFrom, 85);
    assert.equal(body.rules.mediumRiskFrom, 70);
    // Only the 52-week window (plus a week of margin) is read, for every driver.
    assert.deepEqual(seen, [{ since: new Date(now() - 53 * 7 * 86_400_000).toISOString() }]);

    assert.deepEqual(body.drivers.map((d: { driverId: string }) => d.driverId), [driverB, driverC, driverA, staffId]);
    const [b, c, a, staff] = body.drivers;
    assert.equal(b.name, 'Bo');
    assert.equal(b.recentScore, 67.65);
    assert.equal(b.shownScore, 68);
    assert.equal(b.riskGroup, 'high');
    assert.equal(b.trend, 'worsening');
    assert.equal(b.trendChange, -19.33);
    assert.equal(b.tripCount, 6);
    assert.equal(b.lastWeekStart, '2026-11-23T05:00:00+00:00');
    assert.equal(c.name, null);
    assert.equal(c.riskGroup, 'medium');
    assert.deepEqual({ score: a.recentScore, group: a.riskGroup, trend: a.trend }, { score: 92, group: 'low', trend: null });
    // A profile with no scored trips is still listed, with nothing to show yet.
    assert.deepEqual(
        { score: staff.recentScore, group: staff.riskGroup, trips: staff.tripCount, last: staff.lastWeekStart },
        { score: null, group: null, trips: 0, last: null },
    );
});

test('lastWeekStart only names a week that counts', async () => {
    const body = await (await createCompanyDriversHandler(deps({
        weeks: [
            // 52 weeks ago: read (inside the margin) but outside the window.
            weekRow(driverA, '2025-11-24T05:00:00+00:00', 90, 5),
            // Dated after this week (a wrong clock).
            weekRow(driverB, '2026-11-30T05:00:00+00:00', 90, 5),
        ],
    }))(list)).json();
    for (const driver of body.drivers) {
        assert.deepEqual(
            { trips: driver.tripCount, last: driver.lastWeekStart, score: driver.recentScore },
            { trips: 0, last: null, score: null },
        );
    }
});

test('stored data that does not look right fails the read instead of showing wrong groups', async () => {
    const good = weekRow(driverA, '2026-11-23T05:00:00+00:00', 90, 1);
    for (const stored of [
        { weeks: [weekRow(driverA, 'not a date', 90, 1)] },
        { weeks: [weekRow(driverA, '2026-11-23T05:00:00+00:00', 101, 1)] },
        { weeks: [weekRow(driverA, '2026-11-23T05:00:00+00:00', 90, 0)] },
        { weeks: [weekRow('not-a-uuid', '2026-11-23T05:00:00+00:00', 90, 1)] },
        { weeks: [{ ...good, average_score: '90' }] },
        // The same week twice would be counted twice.
        { weeks: [good, { ...good, period_start: '2026-11-23T00:00:00-05:00' }] },
        { profiles: [{ user_id: driverA, name: null }] },
    ]) {
        const response = await quietly(() => createCompanyDriversHandler(deps(stored))(list));
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { error: 'company_risk_unavailable' });
    }
    for (const value of [null, {}, { weeks: [] }, { weeks: {}, profiles: [] }]) {
        const response = await quietly(() =>
            createCompanyDriversHandler(deps({}, { findRiskData: async () => value }))(list));
        assert.equal(response.status, 503);
    }
});

test('staff removed between the check and the read are refused, not told the service is down', async () => {
    const d = deps({}, { findRiskData: async () => { throw new CompanyAccessDenied(); } });
    for (const response of [
        await createCompanyDriversHandler(d)(list),
        await createCompanyDriverScoresHandler(d)(scores(`?driverId=${driverA}`)),
    ]) {
        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { error: 'forbidden' });
    }
});

test('only names reach staff, never other profile fields', async () => {
    const body = await (await createCompanyDriversHandler(deps({
        profiles: [{ user_id: driverA, name: 'Ada', email: 'ada@example.test', licence_no: 'X1' }],
    }))(list)).json();
    assert.deepEqual(Object.keys(body.drivers[0]).sort(), [
        'driverId', 'lastWeekStart', 'name', 'recentScore', 'riskGroup', 'shownScore', 'trend', 'trendChange', 'tripCount',
    ]);
});

test('a failed staff check or read is a private 503', async () => {
    const fail = async (): Promise<never> => { throw new Error('private database details'); };
    for (const d of [deps({}, { isStaff: fail }), deps({}, { findRiskData: fail })]) {
        for (const response of await quietly(() => Promise.all([
            createCompanyDriversHandler(d)(list),
            createCompanyDriverScoresHandler(d)(scores(`?driverId=${driverA}`)),
        ]))) {
            assert.equal(response.status, 503);
            assert.deepEqual(await response.json(), { error: 'company_risk_unavailable' });
        }
    }
});

test('one driver\'s scores over time, oldest week first, never a future week', async () => {
    const seen: unknown[] = [];
    const handler = createCompanyDriverScoresHandler(deps({
        seen,
        weeks: [
            weekRow(driverB, '2026-11-30T05:00:00+00:00', 99, 1),
            weekRow(driverB, '2026-11-23T05:00:00+00:00', 62, 1),
            weekRow(driverB, '2026-10-26T04:00:00+00:00', 80, 3),
            weekRow(driverB, '2026-11-16T05:00:00+00:00', 60, 2),
        ],
        profiles: [profile(driverB, 'Bo')],
    }));
    const response = await handler(scores(`?driverId=${driverB.toUpperCase()}`));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(seen, [{ driverId: driverB }]);
    assert.equal(body.driver.driverId, driverB);
    assert.equal(body.driver.name, 'Bo');
    assert.equal(body.driver.riskGroup, 'high');
    assert.equal(body.driver.recentScore, 67.65);
    assert.deepEqual(body.weeks, [
        { weekStart: '2026-10-26T04:00:00+00:00', averageScore: 80, tripCount: 3 },
        { weekStart: '2026-11-16T05:00:00+00:00', averageScore: 60, tripCount: 2 },
        { weekStart: '2026-11-23T05:00:00+00:00', averageScore: 62, tripCount: 1 },
    ]);
});

test('a driver with a profile but no trips has an empty history; an unknown id is 404', async () => {
    const empty = await createCompanyDriverScoresHandler(deps({
        profiles: [profile(driverA, 'Ada')],
    }))(scores(`?driverId=${driverA}`));
    assert.equal(empty.status, 200);
    const body = await empty.json();
    assert.deepEqual(body.weeks, []);
    assert.equal(body.driver.riskGroup, null);

    const unknown = await createCompanyDriverScoresHandler(deps())(scores(`?driverId=${driverC}`));
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), { error: 'driver_not_found' });
});

test('rows for another driver are never mixed into one driver\'s history', async () => {
    for (const stored of [
        { weeks: [weekRow(driverA, '2026-11-23T05:00:00+00:00', 90, 1)] },
        { profiles: [profile(driverA, 'Ada')] },
    ]) {
        const response = await quietly(() =>
            createCompanyDriverScoresHandler(deps(stored))(scores(`?driverId=${driverB}`)));
        assert.equal(response.status, 503);
    }
});

test('a missing, malformed or repeated driverId is 400 and reads nothing', async () => {
    const handler = createCompanyDriverScoresHandler(deps({}, { findRiskData: mustNotRun }));
    for (const query of ['', '?driverId=', '?driverId=bad', `?driverId=${driverA}&driverId=${driverB}`]) {
        const response = await handler(scores(query));
        assert.equal(response.status, 400, query);
        assert.deepEqual(await response.json(), { error: 'invalid_request' });
    }
});
