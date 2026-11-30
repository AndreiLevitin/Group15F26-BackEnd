import type { TripAccess } from '../types/auth.ts';
import type { Authenticate } from './request-auth.ts';

type FindLatest = (access: TripAccess) => Promise<unknown | null>;
type CheckStaff = (access: TripAccess) => Promise<boolean>;
type FindHistory = (access: TripAccess, driverId: string, offset: number) => Promise<unknown[]>;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const headers = { 'Cache-Control': 'no-store' };
const timeZone = 'America/Toronto';

function dateOnly(value: unknown): number {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
        ? date.getTime() : NaN;
}

function toSummary(value: unknown, driverId: string) {
    if (!value || typeof value !== 'object') throw new Error('Invalid summary.');
    const row = value as Record<string, unknown>;
    const start = dateOnly(row.week_start);
    const end = dateOnly(row.week_end);
    if (typeof row.summary_id !== 'string' || !uuid.test(row.summary_id) ||
        typeof row.driver_id !== 'string' || row.driver_id.toLowerCase() !== driverId.toLowerCase() ||
        !Number.isFinite(start) || !Number.isFinite(end) ||
        new Date(start).getUTCDay() !== 1 || end - start !== 6 * 86400000 ||
        typeof row.trip_count !== 'number' || !Number.isSafeInteger(row.trip_count) || row.trip_count < 0 ||
        !(row.average_score === null || (typeof row.average_score === 'number' &&
            Number.isFinite(row.average_score) && row.average_score >= 0 && row.average_score <= 100)) ||
        ((row.trip_count === 0) !== (row.average_score === null)) ||
        typeof row.generated_at !== 'string' || !Number.isFinite(Date.parse(row.generated_at))) {
        throw new Error('Invalid summary.');
    }
    return {
        id: row.summary_id,
        driverId: row.driver_id,
        weekStart: row.week_start as string,
        weekEnd: row.week_end as string,
        averageScore: row.average_score as number | null,
        tripCount: row.trip_count,
        generatedAt: row.generated_at,
    };
}

function unavailable(): Response {
    console.error('Could not read weekly summaries.');
    return Response.json({ error: 'weekly_summary_unavailable' }, { status: 503, headers });
}

export function createLatestWeeklySummaryHandler(findLatest: FindLatest, authenticate: Authenticate) {
    return async (request: Request): Promise<Response> => {
        const auth = await authenticate(request);
        if (!auth.ok) return auth.response;
        try {
            const row = await findLatest(auth.access);
            return Response.json({
                timeZone,
                summary: row === null ? null : toSummary(row, auth.access.userId),
            }, { headers });
        } catch {
            return unavailable();
        }
    };
}

export function createCompanyWeeklySummariesHandler(
    findHistory: FindHistory,
    checkStaff: CheckStaff,
    authenticate: Authenticate,
) {
    return async (request: Request): Promise<Response> => {
        const auth = await authenticate(request);
        if (!auth.ok) return auth.response;
        try {
            if (!await checkStaff(auth.access)) {
                return Response.json({ error: 'forbidden' }, { status: 403, headers });
            }
            const params = new URL(request.url).searchParams;
            const driverId = params.get('driverId') ?? '';
            const offsetText = params.get('offset') ?? '0';
            const offset = Number(offsetText);
            if (params.getAll('driverId').length !== 1 || !uuid.test(driverId) ||
                params.getAll('offset').length > 1 || !/^(0|[1-9]\d*)$/.test(offsetText) ||
                !Number.isSafeInteger(offset) || offset > 1000000) {
                return Response.json({ error: 'invalid_request' }, { status: 400, headers });
            }
            const rows = await findHistory(auth.access, driverId, offset);
            if (!Array.isArray(rows) || rows.length > 51) throw new Error('Invalid summaries.');
            const summaries = rows.map(row => toSummary(row, driverId));
            const hasMore = summaries.length > 50;
            return Response.json({
                timeZone,
                summaries: summaries.slice(0, 50),
                hasMore,
                nextOffset: hasMore ? offset + 50 : null,
            }, { headers });
        } catch {
            return unavailable();
        }
    };
}
