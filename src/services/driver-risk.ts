// AB#123: each driver's risk group, recent score and trend, worked out from
// the stored weekly score_averages rows (AB#93). Pure functions only: no
// HTTP, no Supabase, and the current time is always passed in.
//
// - Recent score: the weekly averages, each weighted by its trip count and
//   by how recent it is. A week's weight halves every 4 weeks (about 30
//   days), so recent driving outweighs older driving. A driver with only
//   old trips keeps the score of those trips; lastWeekStart (company view)
//   shows how old they are.
// - Risk group (report Section 4): from the recent score shown as a whole
//   number. 85 to 100 is low, 70 to 84 medium, below 70 high.
// - Trend: the average of the last 4 weeks against the 4 weeks before.

export const riskRules = {
    /** A week's weight halves every this many weeks. */
    halfLifeWeeks: 4,
    /** Weeks this old or older are left out (their weight would be about 0.01%). */
    windowWeeks: 52,
    /** Fewer scored trips than this in the window gives no risk group. */
    minTripsForGroup: 3,
    /** Lowest rounded recent score in the low and medium risk groups. */
    lowRiskFrom: 85,
    mediumRiskFrom: 70,
    /** Weeks in each half of the trend comparison. */
    trendWeeks: 4,
    /** Fewer scored trips than this in either half gives no trend. */
    minTripsForTrend: 3,
    /** A change of at least this many points is improving or worsening. */
    trendStepPoints: 3,
} as const;

export type RiskGroup = 'low' | 'medium' | 'high';
export type ScoreTrend = 'improving' | 'steady' | 'worsening';

/** One stored weekly average: the week's Monday (America/Toronto) and its trips. */
export interface WeeklyAverage {
    weekStart: string;
    averageScore: number;
    tripCount: number;
}

export interface DriverRisk {
    /** Recency-weighted average, 2 decimals; null with no scored trips in the window. */
    recentScore: number | null;
    /**
     * The whole number to show for recentScore, and the one the risk group
     * is set on (84.5 shows as 85, low). Screens show this, not recentScore.
     */
    shownScore: number | null;
    /** Null when fewer than minTripsForGroup scored trips are in the window. */
    riskGroup: RiskGroup | null;
    /** Null when either half of the comparison has too few trips. */
    trend: ScoreTrend | null;
    /**
     * The change behind the trend, in points (2 decimals), or null. The trend
     * is set on this returned value, like the group on shownScore, so the
     * label always matches the number: 3.00 is improving, 2.99 is steady
     * (a true change of 2.996 is returned as 3.00, so it is improving).
     */
    trendChange: number | null;
    /** Scored trips inside the window. */
    tripCount: number;
}

const dayMs = 86_400_000;
const torontoDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit',
});

/** The America/Toronto calendar date of an instant, as UTC midnight of that date. */
function torontoDay(instantMs: number): number {
    const parts = Object.fromEntries(
        torontoDate.formatToParts(new Date(instantMs)).map(part => [part.type, part.value]),
    );
    return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
}

/**
 * Whole weeks between a stored week and the current Toronto week: 0 is this
 * week, 1 last week. Works on calendar dates, so daylight saving cannot
 * shift a week into its neighbour.
 */
export function weeksAgo(weekStart: string, nowMs: number): number {
    const today = torontoDay(nowMs);
    const mondayIndex = (new Date(today).getUTCDay() + 6) % 7;
    const thisMonday = today - mondayIndex * dayMs;
    return Math.round((thisMonday - torontoDay(Date.parse(weekStart))) / (7 * dayMs));
}

/** The risk group for a score, using the whole number the screen shows. */
export function riskGroupFor(score: number): RiskGroup {
    const shown = Math.round(score);
    if (shown >= riskRules.lowRiskFrom) return 'low';
    if (shown >= riskRules.mediumRiskFrom) return 'medium';
    return 'high';
}

const twoDecimals = (value: number) => Math.round(value * 100) / 100;

function tripWeightedAverage(weeks: { averageScore: number; tripCount: number }[]) {
    const trips = weeks.reduce((total, week) => total + week.tripCount, 0);
    const points = weeks.reduce((total, week) => total + week.averageScore * week.tripCount, 0);
    return { trips, average: trips > 0 ? points / trips : null };
}

export function assessDriver(weeks: readonly WeeklyAverage[], nowMs: number): DriverRisk {
    const dated = weeks
        .filter(week => week.tripCount > 0)
        .map(week => ({ ...week, ago: weeksAgo(week.weekStart, nowMs) }))
        // A week dated after this one (a wrong clock) is left out, never weighted up.
        .filter(week => week.ago >= 0 && week.ago < riskRules.windowWeeks);

    let weight = 0;
    let weighted = 0;
    for (const week of dated) {
        const w = week.tripCount * 0.5 ** (week.ago / riskRules.halfLifeWeeks);
        weight += w;
        weighted += w * week.averageScore;
    }
    const tripCount = dated.reduce((total, week) => total + week.tripCount, 0);
    // Rounded once here, so the group is always the group of the score the
    // response carries (84.495 must not show as 84.50 but group as 84).
    const recent = weight > 0 ? twoDecimals(weighted / weight) : null;

    const latest = tripWeightedAverage(dated.filter(week => week.ago < riskRules.trendWeeks));
    const before = tripWeightedAverage(dated.filter(
        week => week.ago >= riskRules.trendWeeks && week.ago < 2 * riskRules.trendWeeks,
    ));
    let trend: ScoreTrend | null = null;
    let trendChange: number | null = null;
    if (
        latest.average !== null && before.average !== null &&
        latest.trips >= riskRules.minTripsForTrend && before.trips >= riskRules.minTripsForTrend
    ) {
        trendChange = twoDecimals(latest.average - before.average);
        trend = trendChange >= riskRules.trendStepPoints ? 'improving'
            : trendChange <= -riskRules.trendStepPoints ? 'worsening'
            : 'steady';
    }

    return {
        recentScore: recent,
        shownScore: recent === null ? null : Math.round(recent),
        riskGroup: recent !== null && tripCount >= riskRules.minTripsForGroup
            ? riskGroupFor(recent) : null,
        trend,
        trendChange,
        tripCount,
    };
}
