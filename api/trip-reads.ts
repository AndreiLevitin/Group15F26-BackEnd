// Serves /api/trip-result, /api/trip-history, /api/trip-route, /api/score-averages,
// /api/weekly-summary, /api/company-weekly-summaries, /api/score-alerts,
// /api/read-score-alert, /api/company-drivers and /api/company-driver-scores
// (see rewrites in vercel.json and src/lib/route-dispatch.ts).
import { preflight, withCors } from '../src/lib/cors.ts';
import { authenticate } from '../src/lib/request-auth.ts';
import { dispatch } from '../src/lib/route-dispatch.ts';
import { findCompanyRiskData } from '../src/repositories/company-risk-repository.ts';
import { findUserScoreAlerts, markUserScoreAlertRead } from '../src/repositories/score-alert-repository.ts';
import { findUserScoreAverages } from '../src/repositories/score-averages-repository.ts';
import { findUserTripHistory } from '../src/repositories/trip-history-repository.ts';
import { findTripResult } from '../src/repositories/trip-result-repository.ts';
import { SupabaseTripRouteReader } from '../src/repositories/trip-route-repository.ts';
import { findTripScoringResult } from '../src/repositories/trip-scoring-result-repository.ts';
import {
    findDriverWeeklySummaries,
    findLatestWeeklySummary,
    isCompanyStaff,
} from '../src/repositories/weekly-summary-read-repository.ts';
import { createCompanyDriverScoresHandler, createCompanyDriversHandler } from '../src/services/company-drivers-handler.ts';
import { createReadScoreAlertHandler, createScoreAlertsHandler } from '../src/services/score-alert-handler.ts';
import { createScoreAveragesHandler } from '../src/services/score-averages-handler.ts';
import { createTripHistoryHandler } from '../src/services/trip-history-handler.ts';
import { createTripResultHandler } from '../src/services/trip-result.ts';
import { TripRouteHandler } from '../src/services/trip-route-handler.ts';
import {
    createCompanyWeeklySummariesHandler,
    createLatestWeeklySummaryHandler,
} from '../src/services/weekly-summary-handler.ts';

const tripRoute = new TripRouteHandler(new SupabaseTripRouteReader(), authenticate);
// AB#123: the same staff check as AB#129's company weekly summaries.
const companyRisk = {
    authenticate,
    isStaff: isCompanyStaff,
    findRiskData: findCompanyRiskData,
};

const handler = dispatch({
    'score-alerts': {
        GET: withCors(createScoreAlertsHandler(findUserScoreAlerts, authenticate)),
        OPTIONS: preflight,
    },
    'read-score-alert': {
        POST: withCors(createReadScoreAlertHandler(markUserScoreAlertRead, authenticate)),
        OPTIONS: preflight,
    },
    'weekly-summary': {
        GET: withCors(createLatestWeeklySummaryHandler(findLatestWeeklySummary, authenticate)),
        OPTIONS: preflight,
    },
    'company-weekly-summaries': {
        GET: withCors(createCompanyWeeklySummariesHandler(
            findDriverWeeklySummaries, isCompanyStaff, authenticate,
        )),
        OPTIONS: preflight,
    },
    'trip-result': {
        GET: withCors(createTripResultHandler(findTripResult, findTripScoringResult, authenticate)),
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
export const POST = handler;
