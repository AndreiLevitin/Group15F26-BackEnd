// Serves /api/trip-result, /api/trip-history, /api/trip-route, /api/score-averages,
// /api/company-drivers and /api/company-driver-scores
// (see rewrites in vercel.json and src/lib/route-dispatch.ts).
import { preflight, withCors } from '../src/lib/cors.ts';
import { authenticate } from '../src/lib/request-auth.ts';
import { dispatch } from '../src/lib/route-dispatch.ts';
import { findUserScoreAverages } from '../src/repositories/score-averages-repository.ts';
import { findUserTripHistory } from '../src/repositories/trip-history-repository.ts';
import { findTripResult } from '../src/repositories/trip-result-repository.ts';
import { createScoreAveragesHandler } from '../src/services/score-averages-handler.ts';
import { createTripHistoryHandler } from '../src/services/trip-history-handler.ts';
import { createTripResultHandler } from '../src/services/trip-result.ts';
import { SupabaseTripRouteReader } from '../src/repositories/trip-route-repository.ts';
import { TripRouteHandler } from '../src/services/trip-route-handler.ts';
import { findCompanyRiskData, isCompanyStaff } from '../src/repositories/company-risk-repository.ts';
import { createCompanyDriverScoresHandler, createCompanyDriversHandler } from '../src/services/company-drivers-handler.ts';

const tripRoute = new TripRouteHandler(new SupabaseTripRouteReader(), authenticate);
const companyRisk = {
    authenticate,
    isStaff: isCompanyStaff,
    findRiskData: findCompanyRiskData,
};

const handler = dispatch({
    'trip-result': {
        GET: withCors(createTripResultHandler(findTripResult, authenticate)),
        OPTIONS: preflight,
    },
    'trip-history': {
        GET: withCors(createTripHistoryHandler(findUserTripHistory, authenticate)),
        OPTIONS: preflight,
    },
    'trip-route': {
        GET: withCors(tripRoute.GET),
        OPTIONS: preflight,
    },
    'score-averages': {
        GET: withCors(createScoreAveragesHandler(findUserScoreAverages, authenticate)),
        OPTIONS: preflight,
    },
    'company-drivers': {
        GET: withCors(createCompanyDriversHandler(companyRisk)),
        OPTIONS: preflight,
    },
    'company-driver-scores': {
        GET: withCors(createCompanyDriverScoresHandler(companyRisk)),
        OPTIONS: preflight,
    },
});

export const GET = handler;
export const OPTIONS = handler;
