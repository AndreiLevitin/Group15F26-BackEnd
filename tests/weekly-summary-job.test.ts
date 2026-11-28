import test from 'node:test';
import assert from 'node:assert/strict';
import { createWeeklySummaryJobHandler } from '../src/services/weekly-summary-job.ts';

const result = {
    weekStart: '2026-11-16',
    weekEnd: '2026-11-22',
    generatedCount: 3,
    timeZone: 'America/Toronto' as const,
};

function request(authorization?: string) {
    return new Request('https://example.test/api/weekly-summary-job', {
        headers: authorization ? { Authorization: authorization } : {},
    });
}

test('missing or wrong authorization never generates summaries', async () => {
    let calls = 0;
    const handler = createWeeklySummaryJobHandler(
        async () => { calls++; return result; },
        () => 'test-secret',
    );
    for (const header of [undefined, 'Bearer wrong', 'test-secret']) {
        const response = await handler(request(header));
        assert.equal(response.status, 401);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
    }
    assert.equal(calls, 0);
});

test('missing secret prevents database access', async () => {
    let calls = 0;
    const handler = createWeeklySummaryJobHandler(
        async () => { calls++; return result; },
        () => undefined,
    );
    assert.equal((await handler(request('Bearer undefined'))).status, 401);
    assert.equal(calls, 0);
});

test('authorized job generates summaries and returns the result', async () => {
    let calls = 0;
    const handler = createWeeklySummaryJobHandler(
        async () => { calls++; return result; },
        () => 'test-secret',
    );
    const response = await handler(request('Bearer test-secret'));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), result);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(calls, 1);
});

test('a repeated job with no new summaries is successful', async () => {
    const handler = createWeeklySummaryJobHandler(
        async () => ({ ...result, generatedCount: 0 }),
        () => 'test-secret',
    );
    const response = await handler(request('Bearer test-secret'));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).generatedCount, 0);
});

test('request parameters cannot choose an account or generation date', async () => {
    const handler = createWeeklySummaryJobHandler(
        async (...args: unknown[]) => {
            assert.equal(args.length, 0);
            return result;
        },
        () => 'test-secret',
    );
    const response = await handler(new Request(
        'https://example.test/api/weekly-summary-job?userId=other&asOf=2099-01-01',
        { headers: { Authorization: 'Bearer test-secret' } },
    ));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), result);
});

test('database failure returns 503 without exposing details', async () => {
    const handler = createWeeklySummaryJobHandler(
        async () => { throw new Error('private database details'); },
        () => 'test-secret',
    );
    const response = await handler(request('Bearer test-secret'));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'weekly_summary_unavailable' });
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
});
