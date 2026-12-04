// AB#125 proving test for story 122 (report Section 4): the company sees
// each driver's risk group (85–100 low, 70–84 medium, below 70 high) and how
// their score changes over time, from the stored weekly averages (AB#123).
// Node 24; no dependencies; uses only the public HTTP API.
//
//   1. Supabase SQL editor: run scripts/fixtures/company-risk-proving-seed.sql
//   2. PROVE_STAFF_EMAIL=... PROVE_STAFF_PASSWORD=... \
//        node scripts/prove-company-risk.mjs https://revolutioninsure-back-end.vercel.app
//   3. Supabase SQL editor: run scripts/fixtures/company-risk-proving-cleanup.sql
//
// The staff account is an existing account with a row in company_staff.
// The script also signs up one ordinary driver (proving-125-driver-<time>
// @example.com) to prove a non-staff account is refused. Passwords and
// tokens are never printed.
// Exit codes: 0 = every check passed; 1 = a check failed (file a Bug);
// 2 = setup failed (backend unreachable, seed missing, staff sign-in
// refused...), not a product bug.

import { randomUUID } from 'node:crypto';

// Any failure that is not a check (usage, setup step, timeout, unreachable
// backend) ends the run as "setup failed", never as a failed check.
process.on('uncaughtException', error => {
    console.error(`\nSetup failed, not a product bug: ${error.message}`);
    process.exit(2);
});

const arg = process.argv[2];
if (!arg) throw Error('Usage: node scripts/prove-company-risk.mjs <backend-url>');
const base = new URL(arg);
if (base.protocol !== 'https:') throw Error('Expected an HTTPS backend URL.');
if (base.pathname !== '/') throw Error('Pass the backend origin only, without a path.');
const staffEmail = process.env.PROVE_STAFF_EMAIL;
const staffPassword = process.env.PROVE_STAFF_PASSWORD;
if (!staffEmail || !staffPassword) throw Error('Set PROVE_STAFF_EMAIL and PROVE_STAFF_PASSWORD for a company staff account.');

async function call(path, { body, token, method } = {}) {
    const response = await fetch(new URL(path, base), {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: {
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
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
    if (response.status < 200 || response.status >= 300) throw new SetupError(`${what}: ${describe(response)}`);
    return response;
}

// --- an independent check of the weighting -----------------------------------
// Recomputes each driver's recent score from the weeks the detail endpoint
// returns, with the rules the backend sends, counting Toronto calendar weeks.

const dayMs = 86_400_000;
const torontoDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' });
function torontoDay(ms) {
    const p = Object.fromEntries(torontoDate.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day));
}
function weeksAgo(weekStart, nowMs) {
    const today = torontoDay(nowMs);
    const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * dayMs;
    return Math.round((monday - torontoDay(Date.parse(weekStart))) / (7 * dayMs));
}
function expectedRecentScore(weeks, rules, nowMs) {
    let weight = 0;
    let points = 0;
    for (const week of weeks) {
        const ago = weeksAgo(week.weekStart, nowMs);
        if (ago < 0 || ago >= rules.windowWeeks) continue;
        const w = week.tripCount * 0.5 ** (ago / rules.halfLifeWeeks);
        weight += w;
        points += w * week.averageScore;
    }
    return weight > 0 ? Math.round((points / weight) * 100) / 100 : null;
}
const groupFor = (score, rules) => {
    const shown = Math.round(score);
    return shown >= rules.lowRiskFrom ? 'low' : shown >= rules.mediumRiskFrom ? 'medium' : 'high';
};

// The seeded drivers and the answer worked out for each by AB#123's own
// assessDriver() over the same trips (see the seed file for the trips).
const seeded = {
    'low-edge': { recentScore: 84.5, riskGroup: 'low', trend: null, trendChange: null, tripCount: 4, weeks: 1 },
    'medium-top': { recentScore: 84, riskGroup: 'medium', trend: null, trendChange: null, tripCount: 3, weeks: 1 },
    'medium-edge': { recentScore: 69.5, riskGroup: 'medium', trend: null, trendChange: null, tripCount: 4, weeks: 1 },
    'high': { recentScore: 69.33, riskGroup: 'high', trend: null, trendChange: null, tripCount: 3, weeks: 1 },
    'improving': { recentScore: 74.08, riskGroup: 'medium', trend: 'improving', trendChange: 20, tripCount: 6, weeks: 2 },
    'worsening': { recentScore: 75.92, riskGroup: 'medium', trend: 'worsening', trendChange: -20, tripCount: 6, weeks: 2 },
    'not-enough': { recentScore: 90, riskGroup: null, trend: null, trendChange: null, tripCount: 2, weeks: 1 },
    'recent-counts-most': { recentScore: 61.35, riskGroup: 'high', trend: null, trendChange: null, tripCount: 13, weeks: 2 },
};
const near = (a, b) => a !== null && b !== null && Math.abs(a - b) < 0.011;

// --- run -----------------------------------------------------------------------

console.log(`AB#125 proving test (story 122, company view) against ${base.origin}`);
console.log(`Run at ${new Date().toISOString()}`);

const health = await call('/api/health');
if (health.status !== 200) throw new SetupError(`Backend not healthy: ${describe(health)}`);

const staff = required(await call('/api/sign-in', { body: { email: staffEmail, password: staffPassword } }), 'staff sign-in')
    .body.session.accessToken;

const stamp = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${randomUUID().slice(0, 6)}`;
const driverEmail = `proving-125-driver-${stamp}@example.com`;
const signUp = required(await call('/api/sign-up', { body: { email: driverEmail, password: `D-${randomUUID()}` } }), 'driver sign-up');
const driver = signUp.body.session.accessToken;
console.log(`Ordinary driver: ${driverEmail}`);

const list = await call('/api/company-drivers', { token: staff });
if (list.status === 403) throw new SetupError('The staff account is not in company_staff.');
required(list, 'staff reads the company view');
// A list without its rules or drivers cannot be checked at all: report it
// as a failed check (a product bug), not as a setup problem.
if (!list.body?.rules || !Array.isArray(list.body?.drivers)) {
    check('0.1', 'The company view answers with its rules and drivers', false, JSON.stringify(list.body)?.slice(0, 200));
    console.log('\nA check failed: file a Bug (story 122 acceptance).');
    process.exit(1);
}
const rules = list.body.rules;
const byLabel = {};
for (const d of list.body.drivers ?? []) {
    const match = /^Proving 125 (.+)$/.exec(d.name ?? '');
    if (match && match[1] in seeded) byLabel[match[1]] = d;
}
const missing = Object.keys(seeded).filter(label => !byLabel[label]);
if (missing.length) throw new SetupError(`Seeded drivers missing (${missing.join(', ')}): run the seed first.`);

// 1. Only company staff ------------------------------------------------------
section('1. Only company staff can see the company view');

const someId = byLabel.high.driverId;
const noToken = [await call('/api/company-drivers'), await call(`/api/company-driver-scores?driverId=${someId}`)];
check('1.1', 'No token: refused on both endpoints', noToken.every(r => r.status === 401), noToken.map(describe).join(', '));

const asDriver = [
    await call('/api/company-drivers', { token: driver }),
    await call(`/api/company-driver-scores?driverId=${someId}`, { token: driver }),
    await call('/api/company-drivers?staff=true&role=admin', { token: driver }),
];
check('1.2', 'An ordinary driver: 403 on both endpoints, even when asking to be staff',
    asDriver.every(r => r.status === 403 && r.body?.error === 'forbidden'), asDriver.map(describe).join(', '));

check('1.3', 'Company staff: the list is returned', list.status === 200, describe(list));

// 2. Risk groups -------------------------------------------------------------
section('2. Each driver\'s risk group (85–100 low, 70–84 medium, below 70 high)');

check('2.1', 'The thresholds the backend uses are 85 and 70',
    rules?.lowRiskFrom === 85 && rules?.mediumRiskFrom === 70, `low from ${rules?.lowRiskFrom}, medium from ${rules?.mediumRiskFrom}`);

let n = 2;
for (const [label, want] of Object.entries(seeded)) {
    const got = byLabel[label];
    const shown = Math.round(want.recentScore);
    check(`2.${n++}`, `${label}: group ${want.riskGroup ?? 'none'}, recent score ${want.recentScore} (shown ${shown}), ${want.tripCount} trips`,
        got.riskGroup === want.riskGroup && near(got.recentScore, want.recentScore) &&
            got.shownScore === shown && got.tripCount === want.tripCount,
        `group ${got.riskGroup ?? 'none'}, score ${got.recentScore} (shown ${got.shownScore}), trips ${got.tripCount}`);
}

// shownScore is the whole number of recentScore, and the group is set on it.
const inconsistent = (list.body.drivers ?? []).filter(d =>
    d.recentScore === null
        ? d.riskGroup !== null || d.shownScore !== null
        : d.shownScore !== Math.round(d.recentScore) ||
            d.riskGroup !== (d.tripCount >= rules.minTripsForGroup ? groupFor(d.shownScore, rules) : null));
check(`2.${n++}`, 'Every listed driver (real ones too): the shown score is the whole recent score, and the group matches it and the trip count',
    inconsistent.length === 0, `${list.body.drivers.length} drivers, ${inconsistent.length} inconsistent`);

const rank = d => (d.riskGroup === 'high' ? 0 : d.riskGroup === 'medium' ? 1 : d.riskGroup === 'low' ? 2 : 3);
const ranks = list.body.drivers.map(rank);
check(`2.${n++}`, 'Riskiest drivers are listed first', ranks.every((r, i) => i === 0 || ranks[i - 1] <= r), ranks.join(''));

// 3. Score over time ----------------------------------------------------------
section('3. How each driver\'s score changes over time');

n = 1;
for (const [label, want] of Object.entries(seeded)) {
    check(`3.${n++}`, `${label}: trend ${want.trend ?? 'none'}${want.trendChange === null ? '' : ` (${want.trendChange > 0 ? '+' : ''}${want.trendChange})`}`,
        byLabel[label].trend === want.trend && (want.trendChange === null
            ? byLabel[label].trendChange === null : near(byLabel[label].trendChange, want.trendChange)),
        `trend ${byLabel[label].trend ?? 'none'}, change ${byLabel[label].trendChange}`);
}

const nowMs = Date.parse(list.body.calculatedAt);
for (const [label, want] of Object.entries(seeded)) {
    const detail = await call(`/api/company-driver-scores?driverId=${byLabel[label].driverId}`, { token: staff });
    const weeks = detail.body?.weeks ?? [];
    const ascending = weeks.every((w, i) => i === 0 || Date.parse(w.weekStart) > Date.parse(weeks[i - 1].weekStart));
    const recomputed = expectedRecentScore(weeks, rules, nowMs);
    check(`3.${n++}`, `${label}: ${want.weeks} week(s) of history, oldest first, and the recent score recomputed from them matches`,
        detail.status === 200 && weeks.length === want.weeks && ascending &&
            near(recomputed, byLabel[label].recentScore) && detail.body.driver?.riskGroup === byLabel[label].riskGroup,
        `${describe(detail)}, ${weeks.length} weeks, recomputed ${recomputed} vs ${byLabel[label].recentScore}`);
}

const recent = byLabel['recent-counts-most'];
const plain = (10 * 98 + 3 * 60) / 13;
check(`3.${n++}`, 'Recent driving counts most: a plain average would say low, the company sees high',
    groupFor(plain, rules) === 'low' && recent.riskGroup === 'high',
    `plain average ${plain.toFixed(2)} (${groupFor(plain, rules)}), recent score ${recent.recentScore} (${recent.riskGroup})`);

const unknown = await call(`/api/company-driver-scores?driverId=${randomUUID()}`, { token: staff });
const bad = await call('/api/company-driver-scores?driverId=not-an-id', { token: staff });
check(`3.${n++}`, 'An unknown driver is 404, a malformed id is 400',
    unknown.status === 404 && bad.status === 400, `${describe(unknown)}, ${describe(bad)}`);

// --- summary -------------------------------------------------------------------

const failed = results.filter(r => !r.passed);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} checks passed.`);
for (const r of failed) console.log(`  FAIL: ${r.id} ${r.description}`);
if (failed.length) console.log('\nA check failed: file a Bug (story 122 acceptance).');
console.log('\nNow run scripts/fixtures/company-risk-proving-cleanup.sql in the SQL editor.');
process.exitCode = failed.length ? 1 : 0;
