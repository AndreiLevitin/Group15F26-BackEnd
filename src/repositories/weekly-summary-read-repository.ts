import { createUserClient } from '../lib/supabase.ts';
import type { TripAccess } from '../types/auth.ts';

const summaryFields =
    'summary_id, driver_id, week_start, week_end, average_score, trip_count, generated_at';

export async function isCompanyStaff(access: TripAccess): Promise<boolean> {
    const client = createUserClient(access.accessToken);
    const { data, error } = await client.rpc('is_company_staff');

    if (error || typeof data !== 'boolean') {
        throw new Error('Could not check company access.');
    }
    return data;
}

export async function findLatestWeeklySummary(
    access: TripAccess,
): Promise<unknown | null> {
    const client = createUserClient(access.accessToken);
    const { data, error } = await client
        .from('weekly_summaries')
        .select(summaryFields)
        .eq('driver_id', access.userId)
        .order('week_start', { ascending: false })
        .limit(1)
        .maybeSingle();

    if (error) throw new Error('Could not read weekly summary.');
    return data;
}

// The endpoint checks staff membership first; database RLS also applies.
// Read one extra row so the endpoint can report whether another page exists.
export async function findDriverWeeklySummaries(
    access: TripAccess,
    driverId: string,
    offset: number,
): Promise<unknown[]> {
    const client = createUserClient(access.accessToken);
    const { data, error } = await client
        .from('weekly_summaries')
        .select(summaryFields)
        .eq('driver_id', driverId)
        .order('week_start', { ascending: false })
        .range(offset, offset + 50);

    if (error || !Array.isArray(data)) {
        throw new Error('Could not read driver weekly summaries.');
    }
    return data;
}
