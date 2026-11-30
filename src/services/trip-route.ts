// Trip route domain (AB#172): turns a trip's stored readings, road names and
// scoring decisions into roads in driving order. No HTTP, Supabase or vendor
// code here; storage is reached only through the TripRouteReader port.
import type { TripAccess } from '../types/auth.js';
import type { Place } from '../types/map-service.js';
import type { TripStatus } from '../types/trip.js';
import { gpsDistanceKm } from './gps-distance.ts';
import { hasValidCoordinates } from './gps-validation.ts';
import { shareIntervalTime, SpeedLevels, type SpeedLevel, type SpeedLevelConfig } from './speed-levels.ts';

/** One stored GPS reading with its road and scoring decision. */
export interface RouteSample {
    sampleId: string;
    timeMs: number;
    latitude: number;
    longitude: number;
    speedKmh: number | null;
    speedLimitKmh: number | null;
    /** Null for an unnamed piece of road, or when no name is stored. */
    roadName: string | null;
    /** True when the reading took part in the trip score. */
    scored: boolean;
    readingScore: number | null;
}

export interface RouteInterval {
    startSampleId: string;
    endSampleId: string;
    durationSeconds: number;
    /** Null when the interval was not evaluated. */
    score: number | null;
}

/** Everything the route is built from, in domain terms. */
export interface TripRouteSource {
    tripId: string;
    status: TripStatus;
    score: number | null;
    startTime: string;
    endTime: string | null;
    /** The speed levels saved with the trip's score; null when none were saved. */
    levels: SpeedLevelConfig | null;
    places: { start: Place | null; end: Place | null };
    /** In driving order. */
    samples: readonly RouteSample[];
    intervals: readonly RouteInterval[];
}

/** Port: how the route use case reads a trip. Returns null for a missing trip or someone else's. */
export interface TripRouteReader {
    read(access: TripAccess, tripId: string): Promise<TripRouteSource | null>;
}

export type RouteAvailability = 'available' | 'not_scored' | 'unavailable';

export const UNNAMED_ROAD = 'Unnamed road';

export interface OverLimitTime {
    level: SpeedLevel;
    seconds: number;
}

/** One road in driving order. Driving the same road again later is a new leg. */
export class RouteLeg {
    readonly roadName: string;
    readonly distanceKm: number;
    /** Lowest and highest posted limit along the leg; null when none is known. */
    readonly speedLimitKmh: { min: number; max: number } | null;
    /** Mean score of the leg's scored readings; null when none was scored. For colour only. */
    readonly averageReadingScore: number | null;
    /** Time at each level over the limit, highest level first. */
    readonly overLimit: readonly OverLimitTime[];

    constructor(roadName: string, distanceKm: number, speedLimitKmh: { min: number; max: number } | null,
        averageReadingScore: number | null, overLimit: readonly OverLimitTime[]) {
        this.roadName = roadName;
        this.distanceKm = distanceKm;
        this.speedLimitKmh = speedLimitKmh;
        this.averageReadingScore = averageReadingScore;
        this.overLimit = overLimit;
    }

    get overLimitSeconds(): number {
        return this.overLimit.reduce((sum, t) => sum + t.seconds, 0);
    }
}

export interface RouteEnd {
    roadName: string | null;
    city: string | null;
    province: string | null;
    time: string | null;
}

export interface RouteSummary {
    roadCount: number;
    /** Up to three of the longest roads between start and end, in driving order. */
    via: readonly string[];
    moreRoads: number;
    overLimitRoads: number;
    overLimitSeconds: number;
}

const VIA_ROADS = 3;

export class TripRoute {
    readonly tripId: string;
    readonly availability: RouteAvailability;
    readonly legs: readonly RouteLeg[];
    readonly start: RouteEnd | null;
    readonly end: RouteEnd | null;

    private constructor(tripId: string, availability: RouteAvailability, legs: readonly RouteLeg[],
        start: RouteEnd | null, end: RouteEnd | null) {
        this.tripId = tripId;
        this.availability = availability;
        this.legs = legs;
        this.start = start;
        this.end = end;
    }

    /** Only a completed, scored trip with stored road names has a route. */
    static from(source: TripRouteSource): TripRoute {
        if (source.status !== 'Completed' || source.score === null) {
            return new TripRoute(source.tripId, 'not_scored', [], null, null);
        }
        if (source.levels === null || !source.samples.some(s => s.roadName !== null)) {
            return new TripRoute(source.tripId, 'unavailable', [], null, null);
        }
        const legs = buildLegs(source.samples, source.intervals, new SpeedLevels(source.levels));
        const named = legs.filter(l => l.roadName !== UNNAMED_ROAD);
        const end = (place: Place | null, fallbackRoad: string | null, time: string | null): RouteEnd => ({
            roadName: place?.roadName ?? fallbackRoad, city: place?.city ?? null,
            province: place?.province ?? null, time,
        });
        return new TripRoute(source.tripId, 'available', legs,
            end(source.places.start, named[0]?.roadName ?? null, source.startTime),
            end(source.places.end, named.at(-1)?.roadName ?? null, source.endTime));
    }

    summary(): RouteSummary {
        const named = this.legs.filter(l => l.roadName !== UNNAMED_ROAD);
        const first = named[0]?.roadName, last = named.at(-1)?.roadName;
        const distanceByRoad = new Map<string, number>();
        for (const leg of this.legs) {
            if (leg.roadName === UNNAMED_ROAD || leg.roadName === first || leg.roadName === last) continue;
            distanceByRoad.set(leg.roadName, (distanceByRoad.get(leg.roadName) ?? 0) + leg.distanceKm);
        }
        const between = [...distanceByRoad.keys()];
        const longest = new Set([...between].sort((a, b) => distanceByRoad.get(b)! - distanceByRoad.get(a)!).slice(0, VIA_ROADS));
        const via = between.filter(road => longest.has(road));
        const overLimit = this.legs.filter(l => l.overLimitSeconds > 0);
        return {
            roadCount: this.legs.length,
            via,
            moreRoads: between.length - via.length,
            overLimitRoads: overLimit.length,
            overLimitSeconds: overLimit.reduce((sum, l) => sum + l.overLimitSeconds, 0),
        };
    }
}

interface DraftLeg {
    roadName: string | null;
    samples: RouteSample[];
}

/**
 * Groups readings into legs. Unnamed readings join the next named road; when
 * no named road follows, they form an 'Unnamed road' leg (AC 3).
 */
function groupByRoad(samples: readonly RouteSample[]): DraftLeg[] {
    const drafts: DraftLeg[] = [];
    let pending: RouteSample[] = [];
    for (const sample of samples) {
        if (sample.roadName === null) { pending.push(sample); continue; }
        const last = drafts.at(-1);
        if (last && last.roadName === sample.roadName) last.samples.push(...pending, sample);
        else drafts.push({ roadName: sample.roadName, samples: [...pending, sample] });
        pending = [];
    }
    if (pending.length) drafts.push({ roadName: null, samples: pending });
    return drafts;
}

function buildLegs(samples: readonly RouteSample[], intervals: readonly RouteInterval[], levels: SpeedLevels): RouteLeg[] {
    const drafts = groupByRoad(samples);
    const legOf = new Map<string, number>();
    drafts.forEach((draft, i) => draft.samples.forEach(s => legOf.set(s.sampleId, i)));
    const byId = new Map(samples.map(s => [s.sampleId, s]));

    // Distance: each step between distinct valid readings counts towards the leg it arrives in.
    const distance = drafts.map(() => 0);
    let previous: RouteSample | null = null;
    for (const sample of samples) {
        if (!hasValidCoordinates(sample) || (previous && previous.timeMs === sample.timeMs)) continue;
        if (previous) distance[legOf.get(sample.sampleId)!]! += gpsDistanceKm(previous, sample);
        previous = sample;
    }

    // Over-limit time: shared between interval endpoints exactly as in scoring.
    const overLimit = drafts.map(() => new Map<number, OverLimitTime>());
    for (const interval of intervals) {
        if (interval.score === null) continue;
        shareIntervalTime(interval.startSampleId, interval.endSampleId, interval.durationSeconds, (id, seconds) => {
            const sample = byId.get(id);
            if (!sample || sample.speedKmh === null || sample.speedLimitKmh === null) return;
            const level = levels.forExcess(sample.speedKmh - sample.speedLimitKmh);
            if (!level) return;
            const times = overLimit[legOf.get(id)!]!;
            const time = times.get(level.index) ?? { level, seconds: 0 };
            times.set(level.index, { level, seconds: time.seconds + seconds });
        });
    }

    return drafts.map((draft, i) => {
        const limits = draft.samples.flatMap(s => s.speedLimitKmh === null ? [] : [s.speedLimitKmh]);
        const scores = draft.samples.flatMap(s => s.scored && s.readingScore !== null ? [s.readingScore] : []);
        return new RouteLeg(
            draft.roadName ?? UNNAMED_ROAD,
            distance[i]!,
            limits.length ? { min: Math.min(...limits), max: Math.max(...limits) } : null,
            scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null,
            [...overLimit[i]!.values()].sort((a, b) => b.level.index - a.level.index),
        );
    });
}
