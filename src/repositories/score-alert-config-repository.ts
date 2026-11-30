import { loadScoreAlertConfig } from '../config/score-alert-config.ts';
import { supabase } from '../lib/supabase.js';

export async function syncScoreAlertConfig(): Promise<void> {
    const config = loadScoreAlertConfig(process.env);
    const { error } = await supabase.rpc('configure_score_alerts', {
        p_window_days: config.windowDays,
        p_change_percent: config.changePercent,
        p_low_score_floor: config.lowScoreFloor,
    });
    if (error) throw new Error('Could not configure score alerts.');
}
