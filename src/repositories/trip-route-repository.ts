// DAO for the trip route (AB#172). One call to read_trip_route, which runs as
// the signed-in user and checks ownership in the database. Maps the stored
// rows to domain types; no route logic here.
import { createUserClient } from '../lib/supabase.js';
import type { TripAccess } from '../types/auth.js';
import type { Place } from '../types/map-service.js';
import type { TripStatus } from '../types/trip.js';
import type { SpeedLevelConfig } from '../services/speed-levels.js';
import type { RouteInterval, RouteSample, TripRouteReader, TripRouteSource } from '../services/trip-route.js';

interface StoredRoute {
    trip: { tripId: string; status: TripStatus; score: number | null; startTime: string; endTime: string | null };
    scoringConfig: { toleranceKmh?: unknown; bands?: unknown } | null;
    places: { kind: 'start' | 'end'; roadName: string | null; city: string | null; province: string | null }[];
    samples: { sampleId: string; recordedAt: string; latitude: number; longitude: number; speedKmh: number | null;
        speedLimitKmh: number | null; roadName: string | null; scoringStatus: string | null; readingScore: number | null }[];
    intervals: RouteInterval[];
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The speed levels saved with the score; null for scores saved before levels existed. */
function levelsOf(config: StoredRoute['scoringConfig']): SpeedLevelConfig | null {
    if (!config || !finite(config.toleranceKmh) || !Array.isArray(config.bands) || !config.bands.length) return null;
    const bands = config.bands.map((b: { fromKmh?: unknown; score?: unknown }) =>
        finite(b?.fromKmh) && finite(b?.score) ? { fromKmh: b.fromKmh, score: b.score } : null);
    return bands.every(b => b !== null) ? { toleranceKmh: config.toleranceKmh, bands } : null;
}

function placeOf(stored: StoredRoute, kind: 'start' | 'end'): Place | null {
    const place = stored.places.find(p => p.kind === kind);
    return place ? { roadName: place.roadName, city: place.city, province: place.province } : null;
}

export class SupabaseTripRouteReader implements TripRouteReader {
    async read(access: TripAccess, tripId: string): Promise<TripRouteSource | null> {
        const { data, error } = await createUserClient(access.accessToken)
            .rpc('read_trip_route', { p_trip_id: tripId });
        if (error) throw new Error(`Could not read trip route: ${error.message}`);
        if (!data) return null;
        const stored = data as StoredRoute;
        const samples: RouteSample[] = stored.samples.map(s => ({
            sampleId: s.sampleId, timeMs: Date.parse(s.recordedAt), latitude: s.latitude, longitude: s.longitude,
            speedKmh: s.speedKmh, speedLimitKmh: s.speedLimitKmh, roadName: s.roadName,
            scored: s.scoringStatus === 'used', readingScore: s.readingScore,
        }));
        return {
            tripId: stored.trip.tripId,
            status: stored.trip.status,
            score: stored.trip.score,
            startTime: stored.trip.startTime,
            endTime: stored.trip.endTime,
            levels: levelsOf(stored.scoringConfig),
            places: { start: placeOf(stored, 'start'), end: placeOf(stored, 'end') },
            samples,
            intervals: stored.intervals,
        };
    }
}
