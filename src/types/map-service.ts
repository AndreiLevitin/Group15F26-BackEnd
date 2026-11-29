// The map (geocoding) service: the app's only outside connection (Report
// Section 4). The enrichment use case depends on this interface; TomTom is
// one implementation of it (AB#172).
import type { SampleSpeedLimit, SpeedLimitSample } from './speed-limit.js';

/** One road segment the trace was matched to. */
export interface RoadSegment {
    /** Provider id of the segment; samples refer to it by `providerSegmentId`. */
    segmentId: string;
    /** Null for unnamed pieces such as parking lots and ramps. */
    roadName: string | null;
    speedLimitKmh: number | null;
}

/** The result of matching a GPS trace to roads. */
export interface MatchedTrace {
    /** Exactly one entry per input sample. */
    limits: SampleSpeedLimit[];
    /** Every segment that an entry in `limits` refers to. */
    segments: RoadSegment[];
}

export interface GeoPoint {
    latitude: number;
    longitude: number;
}

/** Where a trip started or ended: road, city and province. */
export interface Place {
    roadName: string | null;
    city: string | null;
    /** Short code, for example 'ON'. */
    province: string | null;
}

/** Provider errors reject; they must never be normalized into missing road data. */
export interface MapService {
    readonly name: string;
    matchTrace(samples: readonly SpeedLimitSample[]): Promise<MatchedTrace>;
    /** Null when the service knows no address near the point. */
    reverseGeocode(point: GeoPoint): Promise<Place | null>;
}
