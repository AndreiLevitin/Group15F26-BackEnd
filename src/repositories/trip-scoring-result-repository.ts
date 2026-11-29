import { supabase } from '../lib/supabase.js';

// The stored scoring audit for one trip (AB#132): the speeding-event count
// and the quality record the band breakdown is worked out from.
// trip_scoring_results is granted to the service role only
// (database/005_per_limit_scoring.sql), so this read runs on the shared
// server client, never the signed-in user's client. It must only be called
// for a trip the caller has already been shown to own: the trip result read
// runs first, as the signed-in user, and a trip that is not theirs is
// answered before this read is ever reached.
export interface StoredScoreBandTime {
    score: number;
    seconds: number;
}

export interface StoredTripScoringResult {
    speeding_events: number | null;
    quality: {
        evaluatedSeconds: number;
        weightedScore: number;
        timeByScore: StoredScoreBandTime[];
    } | null;
}

export async function findTripScoringResult(tripId: string): Promise<StoredTripScoringResult | null> {
    const { data, error } = await supabase
        .from('trip_scoring_results')
        .select('speeding_events, quality')
        .eq('trip_id', tripId)
        .maybeSingle();

    if (error) throw new Error(`Could not read trip scoring result: ${error.message}`);
    return data as StoredTripScoringResult | null;
}