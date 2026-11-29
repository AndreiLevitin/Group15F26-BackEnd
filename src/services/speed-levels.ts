// Speed levels: which scoring band a reading falls into, and how that band is
// described. Scoring and the trip route both use this, so a reading is always
// put into the same level on every screen (AB#172).
import type { SpeedScoreBand } from '../config/trip-scoring-config.js';

/** The part of a scoring configuration that defines speed levels. */
export interface SpeedLevelConfig {
    toleranceKmh: number;
    bands: readonly SpeedScoreBand[];
}

export interface SpeedLevel {
    /** Position in the configured bands, lowest excess first. */
    index: number;
    /** For example '5–16 km/h over' or '50+ km/h over'. */
    label: string;
    /** Points a reading at this level earns. */
    points: number;
}

/**
 * The band index for a speed above the posted limit, or null when the excess
 * is within the tolerance. Bands are ordered by increasing `fromKmh`, and the
 * first band starts at zero.
 */
export function speedLevelIndex(excessKmh: number, config: SpeedLevelConfig): number | null {
    if (!(excessKmh > config.toleranceKmh)) return null;
    let index = 0;
    config.bands.forEach((band, i) => { if (excessKmh >= band.fromKmh) index = i; });
    return index;
}

/** The time of an evaluated interval is shared equally by its two endpoint readings. */
export function shareIntervalTime<T>(start: T, end: T, durationSeconds: number,
    add: (endpoint: T, seconds: number) => void): void {
    add(start, durationSeconds / 2);
    add(end, durationSeconds / 2);
}

/** Speed levels of one scoring configuration, with labels for display. */
export class SpeedLevels {
    private readonly levels: readonly SpeedLevel[];
    private readonly config: SpeedLevelConfig;

    constructor(config: SpeedLevelConfig) {
        this.config = config;
        this.levels = config.bands.map((band, i) => {
            const from = i === 0 ? config.toleranceKmh : band.fromKmh;
            const next = config.bands[i + 1]?.fromKmh;
            const label = next === undefined ? `${from}+ km/h over` : `${from}–${next} km/h over`;
            return { index: i, label, points: band.score };
        });
    }

    /** The level of a reading, or null when it is within the tolerance. */
    forExcess(excessKmh: number): SpeedLevel | null {
        const index = speedLevelIndex(excessKmh, this.config);
        return index === null ? null : this.levels[index] ?? null;
    }
}
