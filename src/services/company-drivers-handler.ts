import type { TripAccess } from '../types/auth.js';
import { assessDriver, riskRules, weeksAgo, type DriverRisk, type WeeklyAverage } from './driver-risk.ts';
import type { Authenticate } from './request-auth.ts';

// AB#123: the company view's two reads (report Section 4).
// GET /api/company-drivers                  every driver's risk group and trend
// GET /api/company-driver-scores?driverId=  one driver's weekly scores over time
// Only company staff (AB#129) get an answer; anyone else is refused before
// anything is read. The figures come from the stored weekly averages and
// are worked out here, so the app never holds its own copy of the rules.

export interface CompanyRiskDependencies {
    authenticate: Authenticate;
    isStaff: (access: TripAccess) => Promise<boolean>;
    /** { weeks, profiles } from database/017's company_driver_risk_data. */
    findRiskData: (access: TripAccess, filter: { since?: string; driverId?: string }) => Promise<unknown>;
    now?: () => number;
}

/** The database refused the read: the caller is not (or no longer) company staff. */
export class CompanyAccessDenied extends Error {
    constructor() {
        super('Company staff only.');
        this.name = 'CompanyAccessDenied';
    }
}

type StoredWeek = WeeklyAverage & { driverId: string };
type Profile = { driverId: string; name: string };

export type CompanyDriver = DriverRisk & {
    driverId: string;
    name: string | null;
    /** The latest counted week with a scored trip, or null. */
    lastWeekStart: string | null;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const headers = { 'Cache-Control': 'no-store' };
const timeZone = 'America/Toronto';
const weekMs = 7 * 86_400_000;

function toWeek(value: unknown): StoredWeek {
    const row = (value ?? {}) as Record<string, unknown>;
    const score = row.average_score;
    const count = row.trip_count;
    if (
        typeof row.driver_id !== 'string' || !uuid.test(row.driver_id) ||
        typeof row.period_start !== 'string' || !Number.isFinite(Date.parse(row.period_start)) ||
        typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100 ||
        typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1
    ) {
        throw new Error('Invalid stored weekly average.');
    }
    return { driverId: row.driver_id.toLowerCase(), weekStart: row.period_start, averageScore: score, tripCount: count };
}

function toProfile(value: unknown): Profile {
    const row = (value ?? {}) as Record<string, unknown>;
    if (
        typeof row.user_id !== 'string' || !uuid.test(row.user_id) ||
        typeof row.name !== 'string'
    ) {
        throw new Error('Invalid stored driver profile.');
    }
    return { driverId: row.user_id.toLowerCase(), name: row.name };
}

function toRiskData(value: unknown): { weeks: StoredWeek[]; profiles: Profile[] } {
    const data = (value ?? {}) as Record<string, unknown>;
    if (!Array.isArray(data.weeks) || !Array.isArray(data.profiles)) {
        throw new Error('Invalid company risk data.');
    }
    const weeks = data.weeks.map(toWeek)
        .sort((a, b) => Date.parse(a.weekStart) - Date.parse(b.weekStart));
    const seen = new Set<string>();
    for (const week of weeks) {
        const key = `${week.driverId} ${Date.parse(week.weekStart)}`;
        if (seen.has(key)) throw new Error('Duplicate stored week.');
        seen.add(key);
    }
    return { weeks, profiles: data.profiles.map(toProfile) };
}

/** Weeks that count now: this week back to the window's edge, never a future-dated one. */
function countedWeeks(weeks: StoredWeek[], nowMs: number): StoredWeek[] {
    return weeks.filter(week => {
        const ago = weeksAgo(week.weekStart, nowMs);
        return ago >= 0 && ago < riskRules.windowWeeks;
    });
}

function describeDriver(
    driverId: string, profile: Profile | undefined, weeks: StoredWeek[], nowMs: number,
): CompanyDriver {
    const counted = countedWeeks(weeks, nowMs);
    return {
        driverId,
        name: profile?.name ?? null,
        ...assessDriver(counted, nowMs),
        lastWeekStart: counted.at(-1)?.weekStart ?? null,
    };
}

// Riskiest first: high, medium, low, then drivers with no group yet; within
// a group the lowest recent score first, then by name.
const groupOrder = { high: 0, medium: 1, low: 2 } as const;
function riskierFirst(a: CompanyDriver, b: CompanyDriver): number {
    const group = (d: CompanyDriver) => (d.riskGroup === null ? 3 : groupOrder[d.riskGroup]);
    return group(a) - group(b)
        || (a.recentScore ?? 101) - (b.recentScore ?? 101)
        || (a.name ?? '').localeCompare(b.name ?? '')
        || a.driverId.localeCompare(b.driverId);
}

function unavailable(error: unknown): Response {
    if (error instanceof CompanyAccessDenied) return forbidden();
    console.error('Could not read company driver risk.');
    return Response.json({ error: 'company_risk_unavailable' }, { status: 503, headers });
}

function forbidden(): Response {
    return Response.json({ error: 'forbidden' }, { status: 403, headers });
}

export function createCompanyDriversHandler(deps: CompanyRiskDependencies) {
    const now = deps.now ?? Date.now;
    return async function GET(request: Request): Promise<Response> {
        const auth = await deps.authenticate(request);
        if (!auth.ok) return auth.response;
        try {
            if (!await deps.isStaff(auth.access)) return forbidden();
            const nowMs = now();
            // One week of margin: the window itself is applied on Toronto dates.
            const since = new Date(nowMs - (riskRules.windowWeeks + 1) * weekMs).toISOString();
            const { weeks, profiles } = toRiskData(await deps.findRiskData(auth.access, { since }));
            const profileById = new Map(profiles.map(p => [p.driverId, p]));
            const weeksByDriver = new Map<string, StoredWeek[]>();
            for (const week of weeks) {
                const list = weeksByDriver.get(week.driverId) ?? [];
                list.push(week);
                weeksByDriver.set(week.driverId, list);
            }
            // Every driver with a profile is listed, driving or not, and so
            // is any account with scored trips but no profile yet.
            const ids = new Set([...profileById.keys(), ...weeksByDriver.keys()]);
            const drivers = [...ids]
                .map(id => describeDriver(id, profileById.get(id), weeksByDriver.get(id) ?? [], nowMs))
                .sort(riskierFirst);
            return Response.json({
                timeZone,
                calculatedAt: new Date(nowMs).toISOString(),
                rules: riskRules,
                drivers,
            }, { headers });
        } catch (error) {
            return unavailable(error);
        }
    };
}

export function createCompanyDriverScoresHandler(deps: CompanyRiskDependencies) {
    const now = deps.now ?? Date.now;
    return async function GET(request: Request): Promise<Response> {
        const auth = await deps.authenticate(request);
        if (!auth.ok) return auth.response;
        try {
            if (!await deps.isStaff(auth.access)) return forbidden();
            const params = new URL(request.url).searchParams;
            const driverId = (params.get('driverId') ?? '').toLowerCase();
            if (params.getAll('driverId').length !== 1 || !uuid.test(driverId)) {
                return Response.json({ error: 'invalid_request' }, { status: 400, headers });
            }
            const { weeks, profiles } = toRiskData(await deps.findRiskData(auth.access, { driverId }));
            // Rows for anyone else mean the filter did not apply: fail, never mix drivers.
            if (weeks.some(w => w.driverId !== driverId) || profiles.some(p => p.driverId !== driverId)) {
                throw new Error('Rows for another driver.');
            }
            if (!weeks.length && !profiles.length) {
                return Response.json({ error: 'driver_not_found' }, { status: 404, headers });
            }
            const nowMs = now();
            return Response.json({
                timeZone,
                calculatedAt: new Date(nowMs).toISOString(),
                rules: riskRules,
                driver: describeDriver(driverId, profiles[0], weeks, nowMs),
                // The whole history for the chart, but never a week dated after this one.
                weeks: weeks
                    .filter(week => weeksAgo(week.weekStart, nowMs) >= 0)
                    .map(({ weekStart, averageScore, tripCount }) => ({ weekStart, averageScore, tripCount })),
            }, { headers });
        } catch (error) {
            return unavailable(error);
        }
    };
}
