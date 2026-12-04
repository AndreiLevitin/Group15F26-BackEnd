import assert from 'node:assert/strict';
import test from 'node:test';
import { createReadScoreAlertHandler, createScoreAlertsHandler } from '../src/services/score-alert-handler.ts';
import type { Authenticate } from '../src/services/request-auth.ts';

const access = {
    userId: '15600000-0000-4000-8000-000000000001',
    accessToken: 'verified-token',
};
const alertId = '15600000-0000-4000-8000-000000000002';
const signedIn: Authenticate = async () => ({ ok: true, access });
const signedOut: Authenticate = async () => ({
    ok: false, response: new Response(null, { status: 401 }),
});
const mustNotRun = async (): Promise<never> => {
    throw new Error('Unexpected database access');
};
const row = {
    alert_id: alertId, driver_id: access.userId, kind: 'low_score',
    previous_score: 80, current_score: 0, change_percent: -100,
    window_days: 30, change_threshold_percent: 10, low_score_floor: 70,
    created_at: '2026-11-29T12:00:00Z', read_at: null,
};
const request = () =>
    new Request('https://example.test/api/score-alerts?userId=other');
const post = (body: unknown) =>
    new Request('https://example.test/api/read-score-alert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });

test('signed-out requests never read or mark alerts', async () => {
    const read = createScoreAlertsHandler(mustNotRun, signedOut);
    const mark = createReadScoreAlertHandler(mustNotRun, signedOut);
    assert.equal((await read(request())).status, 401);
    assert.equal((await mark(post({ alertId }))).status, 401);
});

test('alert reads use verified identity and preserve zero', async () => {
    const handler = createScoreAlertsHandler(async caller => {
        assert.deepEqual(caller, access);
        return [row];
    }, signedIn);
    const response = await handler(request());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const body = await response.json();
    assert.equal(body.alerts[0].currentScore, 0);
    assert.equal(body.alerts[0].readAt, null);
    assert.equal(body.alerts[0].alertId, alertId);
    assert.equal(body.alerts[0].driver_id, undefined);
});

test('no alerts returns a successful empty list', async () => {
    const handler = createScoreAlertsHandler(async () => [], signedIn);
    const response = await handler(request());
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { alerts: [] });
});

test('another owner, duplicates and malformed rows are rejected', async () => {
    for (const rows of [
        [{ ...row, driver_id: alertId }],
        [row, row],
        null,
        [{ ...row, current_score: 101 }],
        [{ ...row, kind: 'unexpected' }],
        [{ ...row, window_days: 0 }],
        [{ ...row, read_at: 'invalid' }],
        [{ ...row, change_percent: Infinity }],
    ]) {
        const handler = createScoreAlertsHandler(async () => rows, signedIn);
        const response = await handler(request());
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), {
            error: 'score_alerts_unavailable',
        });
    }
});

test('mark-read uses verified identity and is safe to repeat', async () => {
    const handler = createReadScoreAlertHandler(async (caller, id) => {
        assert.deepEqual(caller, access);
        assert.equal(id, alertId);
        return true;
    }, signedIn);
    for (let attempt = 0; attempt < 2; attempt++) {
        const response = await handler(post({ alertId, userId: 'other' }));
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { alertId, read: true });
    }
});

test('invalid mark-read bodies never reach storage', async () => {
    const handler = createReadScoreAlertHandler(mustNotRun, signedIn);
    for (const body of [null, [], {}, { alertId: 'bad' }, { alertId: 123 }]) {
        assert.equal((await handler(post(body))).status, 400);
    }
    const malformed = new Request(
        'https://example.test/api/read-score-alert',
        { method: 'POST', body: '{' },
    );
    assert.equal((await handler(malformed)).status, 400);
});

test('missing or other-account alerts return plain not-found', async () => {
    const handler = createReadScoreAlertHandler(async () => false, signedIn);
    const response = await handler(post({ alertId }));
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'score_alert_not_found' });
});

test('storage failures remain private and are not cached', async () => {
    const fail = async (): Promise<never> => {
        throw new Error('private database details');
    };
    const responses = [
        await createScoreAlertsHandler(fail, signedIn)(request()),
        await createReadScoreAlertHandler(fail, signedIn)(post({ alertId })),
    ];
    for (const response of responses) {
        assert.equal(response.status, 503);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
        assert.deepEqual(await response.json(), {
            error: 'score_alerts_unavailable',
        });
    }
});
