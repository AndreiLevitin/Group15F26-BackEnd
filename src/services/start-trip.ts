import type { ConsentRepository } from '../repositories/consent-repository.js';
import type { UserTripRepository } from '../repositories/user-trip-repository.js';
import type { PermissionLevel, Trip } from '../types/trip.js';
import type { Authenticate } from './request-auth.ts';

function activeTripResponse(trip: Trip) {
    return Response.json(
        { error: 'active_trip_exists', message: 'An active trip already exists.', trip },
        { status: 409 },
    );
}
function consentRequiredResponse() {
    return Response.json(
        {
            error: 'consent_required',
            message: 'Consent to driving-data collection is required before starting a trip.',
        },
        { status: 403 },
    );
}

/** POST /api/start-trip: starts a trip owned by the signed-in account. */
export function createStartTripHandler(
    authenticate: Authenticate,
    trips: Pick<UserTripRepository, 'findActiveTrip' | 'findPreviousTripEnd' | 'createActiveTrip'>,
    consent: Pick<ConsentRepository, 'findConsent'>,
) {
    return async function POST(request: Request): Promise<Response> {
        const auth = await authenticate(request);
        if (!auth.ok) return auth.response;

// Consent comes before any trip work (AB#106): an account that has
// not consented starts nothing, and a failed read refuses the start
// as unavailable rather than guessing either way.
        let consentedAt: string | null;
        try {
            consentedAt = await consent.findConsent(auth.access.userId);
        } catch (error) {
            console.error('Failed to read consent:', error);
            return Response.json({ error: 'consent_unavailable' }, { status: 503 });
        }
        if (!consentedAt) return consentRequiredResponse();

        let activeTrip: Trip | null;
        try {
            activeTrip = await trips.findActiveTrip(auth.access);
        } catch (error) {
            console.error('Failed to find active trip:', error);
            return Response.json({ error: 'trip_lookup_failed' }, { status: 503 });
        }
        if (activeTrip) return activeTripResponse(activeTrip);
// The trip records the location permission it runs under (AB#207).
// A start that does not name a known level is refused and creates
// nothing: only the current app calls this endpoint and it always
// sends the level, so a missing or wrong one means a broken caller.
        let permissionLevel: PermissionLevel;
        let startedAt: string | undefined;
        let demo = false;
        try {
            const body = (await request.json()) as { permission_level?: unknown; start_time?: unknown; demo?: unknown } | null;
            const level = body?.permission_level;
            if (
                level !== 'background' && level !== 'foreground' &&
                level !== 'approximate' && level !== 'denied'
            ) {
                return Response.json({ error: 'permission_level_required' }, { status: 400 });
            }
            permissionLevel = level;
// AB#221: a start naming a denied or approximate level is
// refused here, after the active-trip check, and creates
// nothing. The app refuses these levels itself; the backend
// does not create a trip for a caller that sends one either.
// The precise levels ('background' and 'foreground') pass.
            if (level === 'denied' || level === 'approximate') {
                return Response.json(
                    {
                        error: 'permission_level_insufficient',
                        message: 'A trip cannot start with denied or approximate location permission.',
                    },
                    { status: 403 },
                );
            }
// AB#118: a detected trip sends the moment its driving
// began (the conditions recorded under AB#117), and that
// moment, not the server's clock, becomes its start. The
// time is judged here and refused, never quietly replaced:
// it must parse, and it must not be in the future. A manual
// start sends none and keeps the server's time, as before.
            const recordedStart = body?.start_time;
            if (recordedStart !== undefined) {
                const parsed = typeof recordedStart === 'string' ? Date.parse(recordedStart) : NaN;
                if (!Number.isFinite(parsed) || parsed > Date.now()) {
                    return Response.json({ error: 'invalid_start_time' }, { status: 400 });
                }
                startedAt = new Date(parsed).toISOString();
            }
// AB#222: the Fake trip demo replays a recorded trip and starts
// it in the past by the recording's length, so its samples fall
// inside the trip window that scoring uses. Demos run back to back
// would overlap each other, so a demo start is not bounded by the
// previous trip's end. It is still refused in the future.
            demo = body?.demo === true;
        } catch {
            return Response.json({ error: 'permission_level_required' }, { status: 400 });
        }

// AB#118: a recorded start is bounded below as well as above.
// A start earlier than the end of the driver's previous trip
// would overlap a trip that already ended, so it is refused
// the same way as a future start. No ended previous trip
// means no bound, and a start exactly at the previous end is
// allowed. A manual start sends no time and is never bounded.
        if (startedAt !== undefined && !demo) {
            let previousEnd: string | null;
            try {
                previousEnd = await trips.findPreviousTripEnd(auth.access);
            } catch (error) {
                console.error('Failed to find previous trip end:', error);
                return Response.json({ error: 'trip_lookup_failed' }, { status: 503 });
            }
            if (previousEnd !== null && Date.parse(startedAt) < Date.parse(previousEnd)) {
                return Response.json({ error: 'invalid_start_time' }, { status: 400 });
            }
        }

        try {
            const trip = await trips.createActiveTrip(auth.access, permissionLevel, startedAt);
            if (trip) return Response.json({ trip }, { status: 201 });

// Lost a race with a concurrent start for the same account.
            const concurrent = await trips.findActiveTrip(auth.access);
            if (concurrent) return activeTripResponse(concurrent);
            throw new Error('Active-trip conflict without an active trip');
        } catch (error) {
            console.error('Failed to create trip:', error);
            return Response.json({ error: 'trip_creation_failed' }, { status: 503 });
        }
    };
}
