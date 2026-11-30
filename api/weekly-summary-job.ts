import { generateWeeklySummaries } from '../src/repositories/weekly-summary-repository.ts';
import { createWeeklySummaryJobHandler } from '../src/services/weekly-summary-job.ts';

export const GET = createWeeklySummaryJobHandler(generateWeeklySummaries);
