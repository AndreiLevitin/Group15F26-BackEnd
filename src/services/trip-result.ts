import type { StoredTripResult } from '../repositories/trip-result-repository.js';
import type { StoredTripScoringResult } from '../repositories/trip-scoring-result-repository.ts';
import type { TripAccess } from '../types/auth.js';
import type { TripStatus } from '../types/trip.js';
import type { Authenticate } from './request-auth.ts';

export interface TripResultResponse {
    tripId: string;
    status: TripStatus;
    score: number | null;
    reason: string | null;
    startTime: string;
    endTime: string | null;
    distanceKm: number | null;
    durationSeconds: number | null;
    scoreBreakdown: TripScoreBreakdown | null;
}

export interface ScoreBandDeduction {
    readingScore: number;
    seconds: number;
    deduction: number;
}

export interface TripScoreBreakdown {
    speedingEvents: number;
    evaluatedSeconds: number;
    totalDeduction: number;
    bands: ScoreBandDeduction[];
}

type FindTripResult = (access: TripAccess, tripId: string) => Promise<StoredTripResult | null>;
type FindTripScoringResult = (tripId: string) => Promise<StoredTripScoringResult | null>;

// AB#132: the breakdown is worked out from the stored scoring audit, never
// recalculated. Each band's deduction is its share of the points the trip
// lost: (100 - readingScore) weighted by the evaluated time spent at that
// reading score, so the bands add up to the total deduction. A trip scored
// before the audit stored quality (the v1 rows) has no breakdown to give.
function buildScoreBreakdown(stored: StoredTripScoringResult | null): TripScoreBreakdown | null {
    const quality = stored?.quality;
    if (!stored || typeof stored.speeding_events !== 'number' || !quality ||
        !(quality.evaluatedSeconds > 0) || !Array.isArray(quality.timeByScore)) {
        return null;
    }
    const bands = quality.timeByScore.map(entry => ({
        readingScore: entry.score,
        seconds: entry.seconds,
        deduction: (100 - entry.score) * entry.seconds / quality.evaluatedSeconds,
    }));
    return {
        speedingEvents: stored.speeding_events,
        evaluatedSeconds: quality.evaluatedSeconds,
        totalDeduction: bands.reduce((total, band) => total + band.deduction, 0),
        bands,
    };
}
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createTripResultHandler(findTripResult: FindTripResult, findScoringResult: FindTripScoringResult, authenticate: Authenticate) {
    return async function GET(request: Request): Promise<Response> {
        const auth = await authenticate(request);
        if (!auth.ok) return auth.response;

        const json = (body: unknown, status = 200) => Response.json(body, {
            status,
            headers: { 'Cache-Control': 'no-store' },
        });
        const tripIds = new URL(request.url).searchParams.getAll('tripId');
        const tripId = tripIds[0];
        if (tripIds.length !== 1 || !tripId || !uuidPattern.test(tripId)) {
            return json({ error: 'invalid_request', message: 'tripId must be a valid UUID.' }, 400);
        }

        try {
            const trip = await findTripResult(auth.access, tripId);
            // Someone else's trip is reported exactly like a missing one.
            if (!trip) {
                return json({ error: 'trip_not_found', message: 'Trip was not found.' }, 404);
            }

            // durationSeconds is worked out from the start and end times; it
            // stays null while a trip has no end_time yet.
            const durationSeconds = trip.end_time
                ? Math.round((Date.parse(trip.end_time) - Date.parse(trip.start_time)) / 1000)
                : null;

            // AB#132: the scoring audit is read only for a scored trip, and
            // only after the read above has shown the trip is the caller's
            // own (another account's trip was answered 404 at lines 38 to 40
            // of the starting state, before this read exists).
            const scoreBreakdown = trip.status === 'Completed' && trip.trip_score !== null
                ? buildScoreBreakdown(await findScoringResult(tripId))
                : null;

            const result: TripResultResponse = {
                tripId: trip.trip_id,
                status: trip.status,
                score: trip.status === 'Completed' ? trip.trip_score : null,
                // A specific unscored reason is not persisted yet.
                reason: trip.status === 'Completed' && trip.trip_score === null
                    ? 'unscored'
                    : null,
                startTime: trip.start_time,
                endTime: trip.end_time,
                distanceKm: trip.distance_km,
                durationSeconds,
                scoreBreakdown,
            };
            return json(result);
        } catch (error) {
            console.error('Failed to read trip result:', error);
            return json({ error: 'trip_lookup_failed' }, 503);
        }
    };
}
