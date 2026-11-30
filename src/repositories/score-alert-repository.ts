import { createUserClient } from '../lib/supabase.js';
import type { TripAccess } from '../types/auth.js';
import { syncScoreAlertConfig } from './score-alert-config-repository.ts';

export async function findUserScoreAlerts(access: TripAccess): Promise<unknown> {
    await syncScoreAlertConfig();
    const client = createUserClient(access.accessToken);

    // Refresh expired periods before reading alerts, including on a new date.
    const { error: refreshError } = await client.rpc('get_my_score_averages');
    if (refreshError) throw new Error('Could not refresh score averages.');

    const { data, error } = await client.from('driver_score_alerts')
        .select('alert_id,driver_id,kind,previous_score,current_score,change_percent,window_days,change_threshold_percent,low_score_floor,created_at,read_at')
        .eq('driver_id', access.userId)
        .order('created_at', { ascending: false })
        .order('alert_id', { ascending: false })
        .limit(50);
    if (error) throw new Error('Could not read score alerts.');
    return data;
}

export async function markUserScoreAlertRead(
    access: TripAccess,
    alertId: string,
): Promise<boolean> {
    const { data, error } = await createUserClient(access.accessToken)
        .rpc('mark_my_score_alert_read', { p_alert_id: alertId });
    if (error || typeof data !== 'boolean') {
        throw new Error('Could not mark score alert as read.');
    }
    return data;
}
