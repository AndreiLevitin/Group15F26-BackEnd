// AB#213 proving test: road names on a known trip.
// A known trip, driven through the live backend, shows the expected roads.
// Node 24; no dependencies; uses only the public HTTP API (no database keys),
// so it exercises the real TomTom calls, the stored road names and places,
// and GET /api/trip-route exactly as the app sees them.
//
//   node scripts/prove-trip-route-road-names.mjs https://revolutioninsure-back-end.vercel.app
//
// The known trip is the task-70 test trip (scripts/fixtures/task-70-trace.json,
// 616 GPS points, Waterloo). Its timestamps are shifted to end now, keeping the
// intervals, as the app's fake trip does. The offline check of the same trip
// against a recorded TomTom response is `npm run prove:road-names`.
//
// Creates two new accounts (proving-213-a/b-<time>@example.com) and one trip.
// Passwords and tokens are generated here and never printed.
// Exit codes: 0 = every check passed; 1 = a check failed (file a Bug);
// 2 = setup failed (backend unreachable, sign-up refused...), not a product bug.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Named roads of the task-70 trip, in driving order. */
const EXPECTED_ROADS = ['Columbia St W', 'Fischer Hallman Rd N', 'Bearinger Rd',
    'Westmount Rd N', 'Northfield Dr W', 'Weber St N'];
const EXPECTED_PROVINCE = 'ON';
const UNNAMED_ROAD = 'Unnamed road';
/** From the offline run on the recorded TomTom response; shown for comparison, not checked. */
const OFFLINE_REFERENCE = { score: 92, distanceKm: 6.64, overLimitSeconds: 165 };

const arg = process.argv[2];
if (!arg) throw Error('Usage: node scripts/prove-trip-route-road-names.mjs <backend-url>');
const base = new URL(arg);
if (base.protocol !== 'https:') throw Error('Expected an HTTPS backend URL.');
// Paths below start with "/", which would silently drop any path on the URL.
if (base.pathname !== '/') throw Error('Pass the backend origin only, without a path.');

const trace = JSON.parse(readFileSync(new URL('./fixtures/task-70-trace.json', import.meta.url), 'utf8'));
if (!Array.isArray(trace) || trace.length < 2 || trace.some(r => !Array.isArray(r) || r.length !== 4 ||
    r.some(v => typeof v !== 'number' || !Number.isFinite(v)))) throw Error('Invalid task-70 fixture.');

// Seconds plus a random suffix, so two runs at the same moment do not clash.
const stamp = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${randomUUID().slice(0, 6)}`;
const emailA = `proving-213-a-${stamp}@example.com`;
const emailB = `proving-213-b-${stamp}@example.com`;
const passwordA = `A-${randomUUID()}`;
const passwordB = `B-${randomUUID()}`;

async function call(path, { body, token, method } = {}) {
    const response = await fetch(new URL(path, base), {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: {
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(210_000),
        redirect: 'manual',
    });
    let json = null;
    try { json = await response.json(); } catch { /* non-JSON body */ }
    return { status: response.status, body: json };
}

// --- reporting ---------------------------------------------------------------

const results = [];
function section(title) { console.log(`\n${title}`); }
function check(id, description, passed, observed) {
    results.push({ id, description, passed });
    console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${id} ${description}  [${observed}]`);
}
const describe = r => `HTTP ${r.status}${r.body?.error ? ` ${r.body.error}` : ''}`;

class SetupError extends Error {}
function required(response, what) {
    if (response.status < 200 || response.status >= 300) {
        throw new SetupError(`${what}: ${describe(response)}`);
    }
    return response;
}
// Any failure that is not a check (setup step, timeout, unreachable backend)
// ends the run as "setup failed", never as a failed road-name check.
process.on('uncaughtException', error => {
    console.error(`\nSetup failed, not a product bug: ${error.message}`);
    process.exit(2);
});

async function newAccount(email, password) {
    const signUp = required(await call('/api/sign-up', { body: { email, password } }), `sign up ${email}`);
    const token = signUp.body.session.accessToken;
    required(await call('/api/consent', { method: 'POST', token }), `consent for ${email}`);
    return token;
}

const place = p => [p?.road ?? '-', p?.city ?? '-', p?.province ?? '-'].join(', ');
const limitText = l => l ? (l.min === l.max ? `${l.min}` : `${l.min}–${l.max}`) : '—';

// --- run -----------------------------------------------------------------------

console.log(`AB#213 proving test against ${base.origin}`);
console.log(`Run at ${new Date().toISOString()}`);
console.log(`Account A (driver): ${emailA}`);
console.log(`Account B (other):  ${emailB}`);

const health = await call('/api/health');
if (health.status !== 200) throw Error(`Backend not healthy: ${describe(health)}`);
// A deployment without the route API answers with Vercel's own 404 page.
const probe = await call('/api/trip-route?tripId=00000000-0000-4000-8000-000000000000');
if (probe.status !== 401 || !probe.body?.error) {
    throw Error(`This backend has no /api/trip-route (${describe(probe)}); deploy the AB#170 backend first.`);
}

const a = await newAccount(emailA, passwordA);
const b = await newAccount(emailB, passwordB);

const started = required(await call('/api/start-trip', { token: a, body: { permission_level: 'background' } }),
    'A starts a trip');
const tripId = started.body.trip.trip_id;
console.log(`Trip: ${tripId}`);

const startMs = Date.now() - trace.at(-1)[0];
const samples = trace.map(([elapsedMs, latitude, longitude, speed], i) => {
    const previous = trace[i - 1];
    const seconds = previous ? (elapsedMs - previous[0]) / 1000 : 0;
    return { timestamp: new Date(startMs + elapsedMs).toISOString(), latitude, longitude, speed,
        acceleration: seconds > 0 ? (speed - previous[3]) / 3.6 / seconds : 0 };
});
required(await call('/api/upload-trip-samples', { token: a, body: { tripId, samples } }),
    `upload ${samples.length} samples`);
console.log(`Uploaded ${samples.length} samples; ending the trip (enrichment and scoring)...`);

// 1. The known trip is processed --------------------------------------------
section('1. The known trip is processed and scored');

const ended = await call('/api/end-trip', { token: a, body: { tripId } });
check('1.1', 'Ending the trip completes it',
    ended.status === 200 && ended.body?.trip?.status === 'Completed',
    `${describe(ended)}, status ${ended.body?.trip?.status ?? '-'}`);

const result = await call(`/api/trip-result?tripId=${tripId}`, { token: a });
check('1.2', 'The trip has a score (the Route is shown only for scored trips)',
    result.status === 200 && typeof result.body?.score === 'number',
    `${describe(result)}, score ${result.body?.score ?? '-'}, ${result.body?.distanceKm ?? '-'} km`);

// 2. The expected roads -------------------------------------------------------
section('2. The route shows the expected roads');

const route = await call(`/api/trip-route?tripId=${tripId}`, { token: a });
const r = route.body;
check('2.1', 'The route is available',
    route.status === 200 && r?.availability === 'available',
    `${describe(route)}, availability ${r?.availability ?? '-'}`);

const roads = Array.isArray(r?.roads) ? r.roads : [];
const named = roads.map(x => x.name).filter(name => name !== UNNAMED_ROAD);
check('2.2', 'The named roads are the expected ones, in driving order',
    JSON.stringify(named) === JSON.stringify(EXPECTED_ROADS),
    named.join(' → ') || 'no roads');

const unnamed = roads.filter(x => x.name === UNNAMED_ROAD);
check('2.3', 'Pieces without a name are few and short (named roads cover most of the trip)',
    roads.length > 0 && unnamed.reduce((s, x) => s + x.distanceKm, 0) <=
        0.2 * roads.reduce((s, x) => s + x.distanceKm, 0),
    `${unnamed.length} unnamed, ${unnamed.reduce((s, x) => s + x.distanceKm, 0).toFixed(2)} km`);

check('2.4', 'Start and end name a city and the province',
    r?.start?.city && r?.end?.city &&
        r?.start?.province === EXPECTED_PROVINCE && r?.end?.province === EXPECTED_PROVINCE,
    `start: ${place(r?.start)}; end: ${place(r?.end)}`);

// 3. The route adds up to the trip --------------------------------------------
section('3. The route adds up to the trip');

const roadKm = roads.reduce((s, x) => s + x.distanceKm, 0);
const tripKm = result.body?.distanceKm;
// Each road's distance is rounded to 0.01 km in the response.
check('3.1', 'Road distances add up to the trip distance',
    typeof tripKm === 'number' && roads.length > 0 && Math.abs(roadKm - tripKm) <= 0.005 * roads.length + 0.01,
    `${roadKm.toFixed(2)} km on roads vs ${tripKm ?? '-'} km for the trip`);

const roadSeconds = roads.reduce((s, x) => s + x.overLimit.reduce((t, o) => t + o.seconds, 0), 0);
// Each road's seconds per level are rounded to whole seconds.
check('3.2', 'The summary matches the roads (road count, time over the limit)',
    r?.summary?.roadCount === roads.length &&
        Math.abs(r.summary.overLimitSeconds - roadSeconds) <= roads.length,
    `${r?.summary?.roadCount ?? '-'} roads, ${r?.summary?.overLimitSeconds ?? '-'} s vs ${roadSeconds} s on roads`);

// 4. Only the driver sees it ---------------------------------------------------
section('4. Only the driver can read the route');

const noToken = await call(`/api/trip-route?tripId=${tripId}`);
check('4.1', 'Without a session the route is refused', noToken.status === 401, describe(noToken));

const other = await call(`/api/trip-route?tripId=${tripId}`, { token: b });
check('4.2', 'Another account gets the same answer as for a missing trip',
    other.status === 404 && other.body?.error === 'trip_not_found', describe(other));

// --- details and summary ---------------------------------------------------------

if (roads.length) {
    console.log('\nRoute as returned by GET /api/trip-route:');
    console.log(`  Start: ${place(r.start)}`);
    for (const x of roads) {
        const over = x.overLimit.map(o => `${o.levelLabel} ${o.seconds}s`).join(', ') || 'no time over the limit';
        console.log(`  ${x.name}: ${x.distanceKm} km, limit ${limitText(x.speedLimitKmh)} km/h, ` +
            `avg ${x.averageReadingScore ?? '—'}, ${over}`);
    }
    console.log(`  End: ${place(r.end)}`);
    console.log(`  Score ${result.body?.score ?? '-'}, ${tripKm ?? '-'} km, ${r.summary.overLimitSeconds} s over the limit ` +
        `(offline reference: ${OFFLINE_REFERENCE.score}, ${OFFLINE_REFERENCE.distanceKm} km, ` +
        `${OFFLINE_REFERENCE.overLimitSeconds} s)`);
}

const failed = results.filter(x => !x.passed);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} checks passed.`);
for (const x of failed) console.log(`  FAIL: ${x.id} ${x.description}`);
if (failed.length) console.log('\nA check failed: file a Bug (AB#213 acceptance).');
process.exitCode = failed.length ? 1 : 0;
