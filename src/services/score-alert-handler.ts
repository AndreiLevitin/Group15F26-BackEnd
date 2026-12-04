import type { TripAccess } from '../types/auth.ts';
import type { Authenticate } from './request-auth.ts';

type FindAlerts = (access: TripAccess) => Promise<unknown>;
type MarkRead = (access: TripAccess, alertId: string) => Promise<boolean>;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const headers = { 'Cache-Control': 'no-store' };
const finite = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value);
const score = (value: unknown): value is number =>
    finite(value) && value >= 0 && value <= 100;
const timestamp = (value: unknown): value is string =>
    typeof value === 'string' && Number.isFinite(Date.parse(value));

function toAlert(value: unknown, driverId: string) {
    if (!value || typeof value !== 'object') throw new Error('Invalid alert.');
    const row = value as Record<string, unknown>;
    if (typeof row.alert_id !== 'string' || !uuid.test(row.alert_id) ||
        typeof row.driver_id !== 'string' || row.driver_id.toLowerCase() !== driverId.toLowerCase() ||
        (row.kind !== 'low_score' && row.kind !== 'significant_change') ||
        !(row.previous_score === null || score(row.previous_score)) ||
        !score(row.current_score) ||
        !(row.change_percent === null || finite(row.change_percent)) ||
        !finite(row.window_days) || !Number.isSafeInteger(row.window_days) ||
        row.window_days < 1 || row.window_days > 365 ||
        !finite(row.change_threshold_percent) || row.change_threshold_percent <= 0 ||
        !score(row.low_score_floor) || !timestamp(row.created_at) ||
        !(row.read_at === null || timestamp(row.read_at))) {
        throw new Error('Invalid alert.');
    }
    return {
        alertId: row.alert_id,
        kind: row.kind,
        previousScore: row.previous_score as number | null,
        currentScore: row.current_score,
        changePercent: row.change_percent as number | null,
        windowDays: row.window_days,
        changeThresholdPercent: row.change_threshold_percent,
        lowScoreFloor: row.low_score_floor,
        createdAt: row.created_at,
        readAt: row.read_at as string | null,
    };
}

function unavailable(): Response {
    console.error('Could not access score alerts.');
    return Response.json({ error: 'score_alerts_unavailable' }, { status: 503, headers });
}

export function createScoreAlertsHandler(findAlerts: FindAlerts, authenticate: Authenticate) {
    return async (request: Request): Promise<Response> => {
        const auth = await authenticate(request);
        if (!auth.ok) return auth.response;
        try {
            const rows = await findAlerts(auth.access);
            if (!Array.isArray(rows) || rows.length > 50) throw new Error('Invalid alerts.');
            const alerts = rows.map(row => toAlert(row, auth.access.userId));
            if (new Set(alerts.map(alert => alert.alertId.toLowerCase())).size !== alerts.length) {
                throw new Error('Duplicate alerts.');
            }
            return Response.json({ alerts }, { headers });
        } catch {
            return unavailable();
        }
    };
}

export function createReadScoreAlertHandler(markRead: MarkRead, authenticate: Authenticate) {
    return async (request: Request): Promise<Response> => {
        const auth = await authenticate(request);
        if (!auth.ok) return auth.response;
        let alertId: string;
        try {
            const body: unknown = await request.json();
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
            const id = (body as Record<string, unknown>).alertId;
            if (typeof id !== 'string' || !uuid.test(id)) throw new Error();
            alertId = id;
        } catch {
            return Response.json({ error: 'invalid_request' }, { status: 400, headers });
        }
        try {
            if (!await markRead(auth.access, alertId)) {
                return Response.json({ error: 'score_alert_not_found' }, { status: 404, headers });
            }
            return Response.json({ alertId, read: true }, { headers });
        } catch {
            return unavailable();
        }
    };
}
