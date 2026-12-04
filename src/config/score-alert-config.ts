// Score alert defaults agreed for task AB#157.
export interface ScoreAlertConfig {
    windowDays: number;
    changePercent: number;
    lowScoreFloor: number;
}

export const defaultScoreAlertConfig: Readonly<ScoreAlertConfig> = Object.freeze({
    windowDays: 30,
    changePercent: 10,
    lowScoreFloor: 70,
});

export function loadScoreAlertConfig(env: NodeJS.ProcessEnv): ScoreAlertConfig {
    function override(name: string, fallback: number): number {
        const raw = env[name];
        if (raw === undefined) return fallback;
        const value = raw.trim() ? Number(raw) : NaN;
        if (!Number.isFinite(value)) throw new Error(`Invalid ${name}.`);
        return value;
    }

    const config = {
        windowDays: override('SCORE_ALERT_WINDOW_DAYS', defaultScoreAlertConfig.windowDays),
        changePercent: override('SCORE_ALERT_CHANGE_PERCENT', defaultScoreAlertConfig.changePercent),
        lowScoreFloor: override('SCORE_ALERT_LOW_SCORE_FLOOR', defaultScoreAlertConfig.lowScoreFloor),
    };

    if (!Number.isSafeInteger(config.windowDays) || config.windowDays < 1 || config.windowDays > 365) {
        throw new RangeError('SCORE_ALERT_WINDOW_DAYS must be an integer from 1 to 365.');
    }
    if (config.changePercent <= 0) {
        throw new RangeError('SCORE_ALERT_CHANGE_PERCENT must be greater than zero.');
    }
    if (config.lowScoreFloor < 0 || config.lowScoreFloor > 100) {
        throw new RangeError('SCORE_ALERT_LOW_SCORE_FLOOR must be between 0 and 100.');
    }
    return config;
}
