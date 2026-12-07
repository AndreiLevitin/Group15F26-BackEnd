import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Bug 214: a merge left api/trip-reads.ts and user-trip-repository.ts with
// syntax errors. Every unit test still passed, because none of them loads
// the files Vercel actually deploys, and Vercel's compiler deployed its own
// "recovered" guess: most trip-reads routes answered 404 and Start, Upload
// and End crashed. These tests load the real api/ files and send every
// public trip route a request without a session, so a route that has gone
// missing (404) or a file that cannot load fails here instead.

// The source imports its own files as '.js' (Vercel's build maps them to
// the '.ts' files); do the same here so the real api/ files can load.
registerHooks({
    resolve(specifier, context, nextResolve) {
        try {
            return nextResolve(specifier, context);
        } catch (error) {
            if (specifier.startsWith('.') && specifier.endsWith('.js')) {
                return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
            }
            throw error;
        }
    },
});

// Placeholders only, always used (never a developer's real keys): creating
// the Supabase client makes no network call, and every request below is
// refused for having no session before any database work.
process.env.SUPABASE_URL = 'https://placeholder.supabase.co';
process.env.SUPABASE_SECRET_KEY = 'placeholder-secret';
process.env.SUPABASE_PUBLISHABLE_KEY = 'placeholder-publishable';

type Handler = (request: Request) => Promise<Response> | Response;
type Rewrite = { source: string; destination: string };

const rewrites: Rewrite[] = JSON.parse(
    readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'),
).rewrites;

// Every public route of the two groups. Each must keep its rewrite, refuse
// a request with no session (401), and answer its CORS preflight.
const groups = {
    'trip-reads': {
        file: '../api/trip-reads.ts',
        routes: {
            'trip-result': 'GET', 'trip-history': 'GET', 'trip-route': 'GET', 'score-averages': 'GET',
            'weekly-summary': 'GET', 'company-weekly-summaries': 'GET',
            'score-alerts': 'GET', 'read-score-alert': 'POST',
        },
    },
    'trip-lifecycle': {
        file: '../api/trip-lifecycle.ts',
        routes: { 'start-trip': 'POST', 'upload-trip-samples': 'POST', 'end-trip': 'POST' },
    },
} as const;

const expected = Object.entries(groups).flatMap(([group, { file, routes }]) =>
    Object.entries(routes).map(([route, method]) => ({ group, file, route, method })));

function rewriteFor(group: string, route: string): Rewrite | undefined {
    return rewrites.find(r => {
        const target = new URL(r.destination, 'https://example.test');
        return target.pathname === `/api/${group}` && target.searchParams.get('route') === route;
    });
}

test('the API files Vercel deploys load without errors', async () => {
    for (const { file } of Object.values(groups)) {
        await assert.doesNotReject(import(file), `${file} failed to load`);
    }
});

test('every trip route keeps its rewrite and asks for a session', async () => {
    for (const { group, file, route, method } of expected) {
        const rewrite = rewriteFor(group, route);
        assert.ok(rewrite, `vercel.json has no rewrite for ${group} ${route}`);
        const module = await import(file) as Record<string, Handler | undefined>;
        const handler = module[method];
        assert.ok(handler, `${file} exports no ${method} handler`);
        const response = await handler(new Request(new URL(rewrite.destination, 'https://example.test'), {
            method,
            headers: { 'Content-Type': 'application/json' },
            ...(method === 'POST' ? { body: '{}' } : {}),
        }));
        assert.equal(response.status, 401, `${method} ${rewrite.source} answered ${response.status}, expected 401`);
    }
});

test('every trip route answers its CORS preflight', async () => {
    for (const { group, file, route } of expected) {
        const rewrite = rewriteFor(group, route)!;
        const module = await import(file) as Record<string, Handler | undefined>;
        assert.ok(module.OPTIONS, `${file} exports no OPTIONS handler`);
        const response = await module.OPTIONS(new Request(new URL(rewrite.destination, 'https://example.test'), {
            method: 'OPTIONS',
        }));
        // 204 or 403 (origin not allowed) both mean the preflight route exists.
        assert.ok(![404, 405].includes(response.status), `OPTIONS ${rewrite.source} answered ${response.status}`);
    }
});

test('the trip repository has every method the trip endpoints call', async () => {
    const { userTripRepository } = await import('../src/repositories/user-trip-repository.ts');
    for (const method of ['findActiveTrip', 'findPreviousTripEnd', 'createActiveTrip', 'findTrip', 'replaceSamples']) {
        assert.equal(typeof (userTripRepository as unknown as Record<string, unknown>)[method], 'function', method);
    }
});

test('AB#125: every route a web page uses answers its preflight and its real request from an allowed web origin', async () => {
    const before = process.env.CORS_ALLOWED_ORIGINS;
    const origin = 'https://company.example.com';
    process.env.CORS_ALLOWED_ORIGINS = origin;
    // Files that serve no browser page: the health checks and the cron job.
    const notForBrowsers = new Set(['diagnostics.ts', 'weekly-summary-job.ts']);
    // The method a page uses on each route.
    const postRoutes = new Set([
        'sign-up', 'sign-in', 'sign-out', 'refresh-session', 'start-trip', 'upload-trip-samples', 'end-trip', 'read-score-alert',
    ]);
    try {
        const files = readdirSync(new URL('../api/', import.meta.url)).filter(f => f.endsWith('.ts') && !notForBrowsers.has(f));
        const targets: { source: string; target: URL; methods: string[] }[] = [];
        for (const file of files) {
            const path = `/api/${file.replace(/\.ts$/, '')}`;
            const routed = rewrites.filter(r => new URL(r.destination, 'https://example.test').pathname === path);
            if (routed.length) {
                for (const r of routed) {
                    const target = new URL(r.destination, 'https://example.test');
                    targets.push({ source: r.source, target, methods: [postRoutes.has(target.searchParams.get('route') ?? '') ? 'POST' : 'GET'] });
                }
            } else {
                // Served at its own path (consent, profile): both methods.
                targets.push({ source: path, target: new URL(path, 'https://example.test'), methods: ['GET', 'POST'] });
            }
        }
        assert.ok(targets.some(t => t.source === '/api/sign-out'), 'sign-out is checked');
        assert.ok(targets.some(t => t.source === '/api/consent') && targets.some(t => t.source === '/api/profile'));

        for (const { source, target, methods } of targets) {
            const module = await import(`..${target.pathname}.ts`) as Record<string, Handler | undefined>;
            assert.ok(module.OPTIONS, `${source}: no OPTIONS handler`);
            for (const method of methods) {
                const preflightAnswer = await module.OPTIONS(new Request(target, {
                    method: 'OPTIONS',
                    headers: {
                        Origin: origin,
                        'Access-Control-Request-Method': method,
                        'Access-Control-Request-Headers': 'authorization, content-type',
                    },
                }));
                assert.equal(preflightAnswer.status, 204, `OPTIONS ${source} (${method}) answered ${preflightAnswer.status}`);
                assert.equal(preflightAnswer.headers.get('Access-Control-Allow-Origin'), origin, source);

                // The real request (no session, so refused) must still be readable by the page.
                const handler = module[method];
                assert.ok(handler, `${source}: no ${method} handler`);
                const answer = await handler(new Request(target, {
                    method,
                    headers: { Origin: origin, 'Content-Type': 'application/json' },
                    ...(method === 'POST' ? { body: '{}' } : {}),
                }));
                assert.equal(answer.headers.get('Access-Control-Allow-Origin'), origin,
                    `${method} ${source} (${answer.status}): the page could not read the answer`);
            }
        }
    } finally {
        if (before === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
        else process.env.CORS_ALLOWED_ORIGINS = before;
    }
});
