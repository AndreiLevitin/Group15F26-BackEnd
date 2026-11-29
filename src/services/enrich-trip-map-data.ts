import { createHash, randomUUID } from 'node:crypto';
import type { SampleSpeedLimit, SpeedLimitSample } from '../types/speed-limit.js';
import type { MapService, Place, RoadSegment } from '../types/map-service.js';
import { hasValidCoordinates, gpsTimestampMillis } from './gps-validation.ts';

export class EnrichmentBusyError extends Error {
    constructor() { super('Trip enrichment is in progress.'); }
}

/** Everything the map service adds to one trip, stored in one transaction. */
export interface TripMapData {
    samples: readonly SpeedLimitSample[];
    /** One entry per sample. */
    limits: readonly SampleSpeedLimit[];
    /** Road segments the limits refer to, with road names (AB#172). */
    segments: readonly RoadSegment[];
    /** Where the trip started and ended; null when the lookup gave nothing. */
    places: { start: Place | null; end: Place | null };
}

export interface MapDataRepository {
    readSamples(tripId: string): Promise<SpeedLimitSample[]>;
    claim(tripId: string, traceHash: string, provider: string, token: string): Promise<'claimed' | 'cached' | 'busy'>;
    complete(tripId: string, token: string, data: TripMapData): Promise<void>;
    release(tripId: string, token: string): Promise<void>;
}

const isValidSample = (s: SpeedLimitSample) => hasValidCoordinates(s) && Number.isFinite(gpsTimestampMillis(s.recordedAt));

/**
 * Enriches an ended trip with speed limits, road names and its start and end
 * places. No partial writes: a failed trace match leaves the trip retryable
 * and unscored. A failed place lookup only leaves that place empty, so the
 * trip is still saved and scored.
 */
export async function enrichTripMapData(
    tripId: string,
    mapService: MapService,
    repository: MapDataRepository,
): Promise<void> {
    const samples = await repository.readSamples(tripId);
    const hash = createHash('sha256').update(JSON.stringify(samples)).digest('hex');
    const token = randomUUID();
    const claim = await repository.claim(tripId, hash, mapService.name, token);
    if (claim === 'cached') return;
    if (claim === 'busy') throw new EnrichmentBusyError();
    try {
        const valid = samples.filter(isValidSample);
        const matched = valid.length ? await mapService.matchTrace(valid) : { limits: [], segments: [] };
        const limits = [...matched.limits];
        for (const sample of samples) {
            if (!isValidSample(sample)) {
                limits.push({ sampleId: sample.sampleId, speedLimitKmh: null, status: 'invalid_sample',
                    provider: mapService.name, fetchedAt: new Date().toISOString(), providerSegmentId: null });
            }
        }
        checkLimits(samples, limits, mapService.name);
        checkSegments(limits, matched.segments);
        const places = {
            start: await lookUpPlace(mapService, valid[0]),
            end: await lookUpPlace(mapService, valid[valid.length - 1]),
        };
        await repository.complete(tripId, token, { samples, limits, segments: matched.segments, places });
    } catch (error) {
        // Failure to release is safe: a finite database lease allows later recovery.
        await repository.release(tripId, token).catch(() => {});
        throw error;
    }
}

function checkLimits(samples: readonly SpeedLimitSample[], limits: readonly SampleSpeedLimit[], provider: string): void {
    const byId = new Map(limits.map(limit => [limit.sampleId, limit]));
    if (limits.length !== samples.length || byId.size !== samples.length || samples.some(s => {
        const limit = byId.get(s.sampleId);
        return !limit || limit.provider !== provider || !Number.isFinite(Date.parse(limit.fetchedAt)) ||
            (limit.status === 'available' ? !(typeof limit.speedLimitKmh === 'number' &&
                Number.isFinite(limit.speedLimitKmh) && limit.speedLimitKmh > 0) : limit.speedLimitKmh !== null);
    })) throw new Error('Incomplete or invalid speed-limit enrichment.');
}

/** Every segment a sample refers to must be described exactly once. */
function checkSegments(limits: readonly SampleSpeedLimit[], segments: readonly RoadSegment[]): void {
    const ids = new Set(segments.map(s => s.segmentId));
    if (ids.size !== segments.length || segments.some(s => !s.segmentId ||
        (s.roadName !== null && (typeof s.roadName !== 'string' || !s.roadName.trim())) ||
        (s.speedLimitKmh !== null && !(Number.isFinite(s.speedLimitKmh) && s.speedLimitKmh > 0))) ||
        limits.some(l => l.providerSegmentId !== null && !ids.has(l.providerSegmentId))) {
        throw new Error('Incomplete or invalid road segments.');
    }
}

async function lookUpPlace(mapService: MapService, sample: SpeedLimitSample | undefined): Promise<Place | null> {
    if (!sample) return null;
    try {
        return await mapService.reverseGeocode({ latitude: sample.latitude, longitude: sample.longitude });
    } catch {
        return null;
    }
}
