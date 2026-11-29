// Handler for GET /api/trip-route?tripId=<uuid> (AB#172): authentication,
// input checks and HTTP status codes. The route itself is built by the
// TripRoute domain class and shaped by the trip-route-response view.
import type { Authenticate } from './request-auth.ts';
import { TripRoute, type TripRouteReader } from './trip-route.ts';
import { toTripRouteResponse } from './trip-route-response.ts';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const json = (body: unknown, status = 200) => Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
});

export class TripRouteHandler {
    private readonly reader: TripRouteReader;
    private readonly authenticate: Authenticate;

    constructor(reader: TripRouteReader, authenticate: Authenticate) {
        this.reader = reader;
        this.authenticate = authenticate;
    }

    /** Bound, so it can be passed directly to the route table. */
    readonly GET = async (request: Request): Promise<Response> => {
        const auth = await this.authenticate(request);
        if (!auth.ok) return auth.response;

        const tripIds = new URL(request.url).searchParams.getAll('tripId');
        const tripId = tripIds[0];
        if (tripIds.length !== 1 || !tripId || !uuidPattern.test(tripId)) {
            return json({ error: 'invalid_request', message: 'tripId must be a valid UUID.' }, 400);
        }

        try {
            const source = await this.reader.read(auth.access, tripId);
            // Someone else's trip is reported exactly like a missing one.
            if (!source) return json({ error: 'trip_not_found', message: 'Trip was not found.' }, 404);
            return json(toTripRouteResponse(TripRoute.from(source)));
        } catch (error) {
            console.error('Failed to read trip route:', error);
            return json({ error: 'trip_route_failed' }, 503);
        }
    };
}
