// View for GET /api/trip-route (AB#172): the public JSON shape of a trip
// route. The contract is described in docs/trip-route-api.md; the app keeps
// a copy of these types.
import type { RouteAvailability, RouteEnd, RouteLeg, TripRoute } from './trip-route.ts';

export interface RouteEndResponse {
    road: string | null;
    city: string | null;
    /** Short code, for example 'ON'. */
    province: string | null;
    time: string | null;
}

export interface OverLimitResponse {
    /** From the scoring configuration saved with the trip, for example '5–16 km/h over'. */
    levelLabel: string;
    /** Points a reading at this level earns; the app colours the chip by it. */
    points: number;
    seconds: number;
}

export interface RouteRoadResponse {
    name: string;
    distanceKm: number;
    /** Equal min and max when the limit does not change along the road. */
    speedLimitKmh: { min: number; max: number } | null;
    /** Mean of the road's scored readings, only for choosing its colour; null means not evaluated. */
    averageReadingScore: number | null;
    /** Highest level first; empty when the driver was not over the limit. */
    overLimit: OverLimitResponse[];
}

export interface RouteSummaryResponse {
    roadCount: number;
    via: string[];
    moreRoads: number;
    overLimitRoads: number;
    overLimitSeconds: number;
}

/** Only an available route carries start, end, summary and roads. */
export type TripRouteResponse =
    | { tripId: string; availability: Exclude<RouteAvailability, 'available'> }
    | { tripId: string; availability: 'available'; start: RouteEndResponse; end: RouteEndResponse;
        summary: RouteSummaryResponse; roads: RouteRoadResponse[] };

const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;

function endView(end: RouteEnd): RouteEndResponse {
    return { road: end.roadName, city: end.city, province: end.province, time: end.time };
}

function roadView(leg: RouteLeg): RouteRoadResponse {
    return {
        name: leg.roadName,
        distanceKm: round(leg.distanceKm, 2),
        speedLimitKmh: leg.speedLimitKmh,
        averageReadingScore: leg.averageReadingScore === null ? null : round(leg.averageReadingScore, 1),
        overLimit: leg.overLimit.map(t => ({ levelLabel: t.level.label, points: t.level.points, seconds: Math.round(t.seconds) })),
    };
}

export function toTripRouteResponse(route: TripRoute): TripRouteResponse {
    if (route.availability !== 'available' || !route.start || !route.end) {
        return { tripId: route.tripId, availability: route.availability === 'available' ? 'unavailable' : route.availability };
    }
    const summary = route.summary();
    return {
        tripId: route.tripId,
        availability: 'available',
        start: endView(route.start),
        end: endView(route.end),
        summary: { ...summary, via: [...summary.via], overLimitSeconds: Math.round(summary.overLimitSeconds) },
        roads: route.legs.map(roadView),
    };
}
