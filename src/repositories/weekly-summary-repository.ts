import { supabase } from '../lib/supabase.ts';
import type { WeeklySummaryJobResult } from '../services/weekly-summary-job.ts';

export async function generateWeeklySummaries(): Promise<WeeklySummaryJobResult> {
    // The database selects the previous complete Ontario week.
    // No driver ID or date is accepted from the HTTP request.
    const { data, error } = await supabase.rpc('generate_weekly_summaries');
    if (error || !data || typeof data !== 'object') {
        throw new Error('Could not generate weekly summaries.');
    }

    const result = data as Record<string, unknown>;
    if (
        typeof result.weekStart !== 'string' ||
        typeof result.weekEnd !== 'string' ||
        !Number.isFinite(Date.parse(result.weekStart)) ||
        !Number.isFinite(Date.parse(result.weekEnd)) ||
        typeof result.generatedCount !== 'number' ||
        !Number.isSafeInteger(result.generatedCount) ||
        result.generatedCount < 0 ||
        result.timeZone !== 'America/Toronto'
    ) {
        throw new Error('Invalid weekly summary generation result.');
    }

    return {
        weekStart: result.weekStart,
        weekEnd: result.weekEnd,
        generatedCount: result.generatedCount,
        timeZone: 'America/Toronto',
    };
}
