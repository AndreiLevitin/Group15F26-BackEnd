import type { UserTripRepository } from '../repositories/user-trip-repository.js';
import type { Trip } from '../types/trip.js';
import type { TripCompletionResult } from './complete-trip.ts';
import type { Authenticate } from './request-auth.ts';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * POST /api/end-trip. Ownership is confirmed with the user's own token
 * (so RLS applies) before scoring runs; scoring itself needs the service
 * role because it writes results users can never write.
 */
export function createEndTripHandler(
    authenticate: Authenticate,
    trips: Pick<UserTripRepository, 'findTrip'>,
    complete: (tripId: string, endedAt?: string) => Promise<TripCompletionResult>,
) {
    return async function POST(request: Request): Promise<Response> {
        const auth = await authenticate(request);
        if (!auth.ok) return auth.response;

        let body: unknown;
        try { body = await request.json(); }
        catch { return Response.json({ error: 'invalid_request', message: 'Request body must be valid JSON.' }, { status: 400 }); }
        if (!body || typeof body !== 'object' || !('tripId' in body) ||
            typeof body.tripId !== 'string' || !uuidPattern.test(body.tripId)) {
            return Response.json({ error: 'invalid_request', message: 'tripId must be a valid UUID.' }, { status: 400 });
        }
        const tripId = body.tripId;

        // AB#118: a detected trip sends the moment its stop began
        // (the conditions recorded under AB#117). It must parse here;
        // whether it agrees with the trip's start can only be judged
        // once the trip is read, below. A manual end sends none.
        const rawEndTime = (body as { endTime?: unknown }).endTime;
        let endTime: string | undefined;
        if (rawEndTime !== undefined) {
            const parsed = typeof rawEndTime === 'string' ? Date.parse(rawEndTime) : NaN;
            if (!Number.isFinite(parsed)) {
                return Response.json(
                    { error: 'invalid_request', message: 'endTime must be a valid timestamp.' },
                    { status: 400 },
                );
            }
            endTime = new Date(parsed).toISOString();
        }

        let owned: Trip | null;
        try {
            owned = await trips.findTrip(auth.access, tripId);
        } catch (error) {
            console.error('Failed to check trip ownership:', error);
            return Response.json({ error: 'trip_lookup_failed', retryable: true }, { status: 503 });
        }
        // Someone else's trip is reported exactly like a missing one.
        if (!owned) return Response.json({ error: 'trip_not_found', message: 'Trip was not found.' }, { status: 404 });

        // AB#118: the recorded end must agree with the trip it ends:
        // not before its stored start, and not in the future. A time
        // that fails either is refused and the trip stays active, so
        // the driver can still end it by hand, which sends no time.
        if (endTime !== undefined) {
            const endMs = Date.parse(endTime);
            if (endMs < Date.parse(owned.start_time)) {
                return Response.json(
                    { error: 'invalid_request', message: 'endTime must not be before the trip start.' },
                    { status: 400 },
                );
            }
            if (endMs > Date.now()) {
                return Response.json(
                    { error: 'invalid_request', message: 'endTime must not be in the future.' },
                    { status: 400 },
                );
            }
        }

        const result = await complete(tripId, endTime);
        switch (result.kind) {
            case 'Completed': return Response.json({ trip: result.trip });
            case 'NotFound': return Response.json({ error: 'trip_not_found', message: 'Trip was not found.' }, { status: 404 });
            case 'NotActive': return Response.json({ error: 'trip_not_active', trip: result.trip }, { status: 409 });
            case 'Failed': return Response.json({ error: result.error, retryable: result.retryable },
                { status: result.rejectedTrace ? 422 : 503 });
        }
    };
}
