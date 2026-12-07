import assert from 'node:assert/strict';
import test from 'node:test';
import { preflight, withCors } from '../src/lib/cors.ts';

function options(origin = 'http://localhost:8081', method = 'POST', headers = 'content-type') {
    return new Request('https://example.test/api/sign-up', {
        method: 'OPTIONS',
        headers: {
            Origin: origin,
            'Access-Control-Request-Method': method,
            'Access-Control-Request-Headers': headers,
        },
    });
}

test('local browser JSON preflight returns 204 with CORS headers', () => {
    const response = preflight(options());
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8081');
    assert.match(response.headers.get('Access-Control-Allow-Headers') ?? '', /Content-Type/);
});

test('authenticated history preflight allows Authorization', () => {
    const response = preflight(options('http://localhost:8081', 'GET', 'authorization, content-type'));
    assert.equal(response.status, 204);
    assert.match(response.headers.get('Access-Control-Allow-Headers') ?? '', /Authorization/);
});

test('unknown origins, methods and headers are rejected', () => {
    assert.equal(preflight(options('https://untrusted.example')).status, 403);
    assert.equal(preflight(options('http://localhost:8081', 'DELETE')).status, 403);
    assert.equal(preflight(options('http://localhost:8081', 'POST', 'x-custom')).status, 403);
});

test('preflight does not execute the business handler', async () => {
    const handler = withCors(() => assert.fail('must not authenticate or write data'));
    assert.equal((await handler(options())).status, 204);
});

test('CORS preserves authentication errors and makes them readable to the browser', async () => {
    const handler = withCors(() => Response.json(
        { error: 'unauthorized' },
        { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
    ));
    const response = await handler(new Request('https://example.test/api/trip-history', {
        headers: { Origin: 'http://localhost:8081' },
    }));
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'unauthorized' });
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8081');
    assert.equal(response.headers.get('WWW-Authenticate'), 'Bearer');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

test('native requests without Origin still execute normally', async () => {
    const handler = withCors(() => Response.json({ ok: true }, { status: 201 }));
    const response = await handler(new Request('https://example.test/api/start-trip', { method: 'POST' }));
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
});

test('unknown browser origins cannot execute the business handler', async () => {
    const handler = withCors(() => assert.fail('must not execute'));
    const response = await handler(new Request('https://example.test/api/sign-up', {
        method: 'POST', headers: { Origin: 'https://untrusted.example' },
    }));
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
});

// AB#125: web pages allowed through CORS_ALLOWED_ORIGINS.

async function withOrigins<T>(value: string | undefined, run: () => T | Promise<T>): Promise<T> {
    const before = process.env.CORS_ALLOWED_ORIGINS;
    const warn = console.warn;
    console.warn = () => {};
    if (value === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = value;
    try { return await run(); } finally {
        if (before === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
        else process.env.CORS_ALLOWED_ORIGINS = before;
        console.warn = warn;
    }
}

test('AB#125: a configured web origin gets its preflight answered and its requests allowed', async () => {
    await withOrigins('https://company.example.com', async () => {
        const response = preflight(options('https://company.example.com', 'GET', 'authorization'));
        assert.equal(response.status, 204);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://company.example.com');
        assert.equal(response.headers.get('Access-Control-Max-Age'), '600');
        assert.equal(response.headers.get('Vary'), 'Origin');

        const handler = withCors(() => Response.json({ drivers: [] }));
        const answer = await handler(new Request('https://example.test/api/company-drivers', {
            headers: { Origin: 'https://company.example.com' },
        }));
        assert.equal(answer.status, 200);
        assert.equal(answer.headers.get('Access-Control-Allow-Origin'), 'https://company.example.com');
    });
});

test('AB#125: several origins, with spaces; the dev origins stay allowed', async () => {
    await withOrigins(' https://a.example.com , https://b.example.com:8443 , http://localhost:3000, http://127.0.0.1:19006,', () => {
        for (const origin of [
            'https://a.example.com', 'https://b.example.com:8443', 'http://localhost:3000', 'http://127.0.0.1:19006',
            'http://localhost:8081', 'http://127.0.0.1:8081',
        ]) {
            assert.equal(preflight(options(origin)).status, 204, origin);
        }
    });
});

test('AB#125: entries that are not a bare https origin are ignored, never widening access', async () => {
    const bad = [
        '*', 'https://*.example.com', 'http://company.example.com', 'https://company.example.com/',
        'https://company.example.com/app', 'company.example.com', 'https://user@company.example.com', 'not a url',
    ];
    const warnings: string[] = [];
    const warn = console.warn;
    await withOrigins(bad.join(','), () => {
        console.warn = message => { warnings.push(String(message)); };
        try {
            for (const origin of ['https://company.example.com', 'http://company.example.com', 'https://evil.example']) {
                const refused = preflight(options(origin));
                assert.equal(refused.status, 403, origin);
                assert.equal(refused.headers.get('Access-Control-Max-Age'), null, `${origin}: no cached answer for a refusal`);
                assert.equal(refused.headers.get('Access-Control-Allow-Origin'), null, origin);
            }
        } finally { console.warn = warn; }
    });
    assert.equal(warnings.length, bad.length, 'each ignored entry is reported once');
});

test('AB#125: an origin that is not configured is still refused, and the handler never runs', async () => {
    await withOrigins('https://company.example.com', async () => {
        assert.equal(preflight(options('https://company.example.com.evil.example')).status, 403);
        const handler = withCors(() => assert.fail('must not execute'));
        const response = await handler(new Request('https://example.test/api/company-drivers', {
            headers: { Origin: 'https://other.example.com' },
        }));
        assert.equal(response.status, 403);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
    });
});

test('AB#125: with no setting, only the dev origins are allowed (as before)', async () => {
    await withOrigins(undefined, () => {
        assert.equal(preflight(options('http://localhost:8081')).status, 204);
        assert.equal(preflight(options('https://company.example.com')).status, 403);
    });
});
