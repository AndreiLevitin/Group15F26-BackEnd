import { randomUUID } from 'node:crypto';
import { loadTripScoringConfig } from '../config/trip-scoring-config.ts';
import { loadSpeedLimitConfig } from '../config/speed-limit-config.ts';
import { tripCompletionRepository } from '../repositories/trip-completion-repository.ts';
import { readRecordedTripData } from '../repositories/recorded-trip-repository.ts';
import { saveTripScore } from '../repositories/trip-score-repository.ts';
import { tripMapDataRepository } from '../repositories/trip-map-data-repository.ts';
import { enrichTripMapData } from '../services/enrich-trip-map-data.ts';
import { TomTomMapService } from '../services/tomtom-map-service.ts';
import type { TripCompletionDependencies } from '../services/complete-trip.js';
import { logTripCompletion } from './trip-log.ts';

/** Composition root: all concrete storage/provider/environment choices live here. */
export function createTripCompletionDependencies(): TripCompletionDependencies {
    const requestId = randomUUID();
    return {
        repository: tripCompletionRepository,
        scoring: { readRecordedTripData, saveTripScore },
        getConfig() {
            loadSpeedLimitConfig(process.env);
            return loadTripScoringConfig(process.env);
        },
        async enrich(tripId) {
            const config = loadSpeedLimitConfig(process.env);
            if (config) await enrichTripMapData(tripId, new TomTomMapService(config), tripMapDataRepository);
        },
        log: event => logTripCompletion(requestId, event),
    };
}
