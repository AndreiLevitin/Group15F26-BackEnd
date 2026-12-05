import { findUserScoreAlerts, markUserScoreAlertRead } from '../src/repositories/score-alert-repository.ts';
import { createReadScoreAlertHandler, createScoreAlertsHandler } from '../src/services/score-alert-handler.ts';
// Serves /api/trip-result, /api/trip-history, /api/trip-route and /api/score-averages
// (see rewrites in vercel.json and src/lib/route-dispatch.ts).
import { preflight, withCors } from '../src/lib/cors.ts';
import { authenticate } from '../src/lib/request-auth.ts';
import { dispatch } from '../src/lib/route-dispatch.ts';
import { findUserScoreAverages } from '../src/repositories/score-averages-repository.ts';
import { findUserTripHistory } from '../src/repositories/trip-history-repository.ts';
import { findTripResult } from '../src/repositories/trip-result-repository.ts';
import { findTripScoringResult} from "../src/repositories/trip-scoring-result-repository.ts";
import { createScoreAveragesHandler } from '../src/services/score-averages-handler.ts';
import { createTripHistoryHandler } from '../src/services/trip-history-handler.ts';
import { createTripResultHandler } from '../src/services/trip-result.ts';
import { SupabaseTripRouteReader } from '../src/repositories/trip-route-repository.ts';
import { TripRouteHandler } from '../src/services/trip-route-handler.ts';

const tripRoute = new TripRouteHandler(new SupabaseTripRouteReader(), authenticate);

import {
    findLatestWeeklySummary,
    findDriverWeeklySummaries,
    isCompanyStaff,
} from '../src/repositories/weekly-summary-read-repository.ts';
import {
    createLatestWeeklySummaryHandler,
    createCompanyWeeklySummariesHandler,
} from '../src/services/weekly-summary-handler.ts';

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
});

export const GET = handler;
export const OPTIONS = handler;
export const POST = handler;
