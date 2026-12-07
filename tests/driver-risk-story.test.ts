import assert from 'node:assert/strict';
import test from 'node:test';
import { assessDriver, type WeeklyAverage } from '../src/services/driver-risk.ts';

// AB#126: the Story 122 proving test. The AB#123 unit tests cover the
// pieces; this file runs whole drivers end to end, from their stored
// weekly rows to the group and trend the company view shows, for the
// cases the task names: drivers at 85, 84, 70, 69 and with no trips,
// and a trend that matches the stored rows.
// "Now" is Wednesday 25 Nov 2026, noon in Toronto, the same anchor the
// AB#123 tests use: this week's Monday is 23 Nov.
const now = Date.parse('2026-11-25T12:00:00-05:00');
const monday = (weeksBack: number) => {
    const date = new Date(Date.UTC(2026, 10, 23 - 7 * weeksBack));
    // Every week used below is in standard time (after 1 Nov).
    return new Date(date.getTime() + 5 * 3_600_000).toISOString();
};
const week = (weeksBack: number, averageScore: number, tripCount: number): WeeklyAverage =>
    ({ weekStart: monday(weeksBack), averageScore, tripCount });

test('drivers at 85, 84, 70 and 69 land in the groups the report sets', () => {
    // Every week at the same average, so the recency weighting cannot
    // move the score: the driver is at that score however it is weighted.
    const at85 = assessDriver([week(2, 85, 2), week(0, 85, 2)], now);
    assert.equal(at85.recentScore, 85);
    assert.equal(at85.shownScore, 85);
    assert.equal(at85.riskGroup, 'low');
    assert.equal(at85.tripCount, 4);

    const at84 = assessDriver([week(1, 84, 2), week(0, 84, 1)], now);
    assert.equal(at84.recentScore, 84);
    assert.equal(at84.shownScore, 84);
    assert.equal(at84.riskGroup, 'medium');
    assert.equal(at84.tripCount, 3);

    const at70 = assessDriver([week(3, 70, 1), week(0, 70, 2)], now);
    assert.equal(at70.recentScore, 70);
    assert.equal(at70.shownScore, 70);
    assert.equal(at70.riskGroup, 'medium');
    assert.equal(at70.tripCount, 3);

    const at69 = assessDriver([week(0, 69, 3)], now);
    assert.equal(at69.recentScore, 69);
    assert.equal(at69.shownScore, 69);
    assert.equal(at69.riskGroup, 'high');
    assert.equal(at69.tripCount, 3);
});

test('a driver with no trips has no score, group or trend', () => {
    assert.deepEqual(assessDriver([], now), {
        recentScore: null, shownScore: null, riskGroup: null,
        trend: null, trendChange: null, tripCount: 0,
    });
});

test('the group is set on the shown number when the weighting lands between two', () => {
    // 84.5 shows as 85, so the driver is low, not medium.
    const edgeLow = assessDriver([week(0, 84.5, 3)], now);
    assert.equal(edgeLow.shownScore, 85);
    assert.equal(edgeLow.riskGroup, 'low');

    // 69.5 shows as 70, so the driver is medium, not high.
    const edgeMedium = assessDriver([week(0, 69.5, 3)], now);
    assert.equal(edgeMedium.shownScore, 70);
    assert.equal(edgeMedium.riskGroup, 'medium');

    // A weighted mix: two trips at 88 last week, two at 82 this week.
    // The older week counts 0.5 ** (1/4) as much per trip,
    // so the score is (88 x 1.6818 + 82 x 2) / 3.6818 = 84.74, which
    // shows as 85: low.
    const weighted = assessDriver([week(1, 88, 2), week(0, 82, 2)], now);
    assert.equal(weighted.recentScore, 84.74);
    assert.equal(weighted.shownScore, 85);
    assert.equal(weighted.riskGroup, 'low');
});

test('the trend is the difference of the two halves of the stored rows', () => {
    const before = [week(7, 60, 2), week(6, 66, 1), week(5, 63, 3), week(4, 69, 2)];
    const latest = [week(3, 78, 2), week(2, 84, 1), week(1, 81, 3), week(0, 87, 2)];
    // Worked out from the rows here, not by the service: each half is
    // the trip-weighted average of its own weeks.
    const halfAverage = (rows: WeeklyAverage[]) =>
        rows.reduce((sum, w) => sum + w.averageScore * w.tripCount, 0) /
        rows.reduce((sum, w) => sum + w.tripCount, 0);
    const expectedChange = Math.round((halfAverage(latest) - halfAverage(before)) * 100) / 100;
    assert.equal(expectedChange, 18);

    const driver = assessDriver([...before, ...latest], now);
    assert.equal(driver.trendChange, expectedChange);
    assert.equal(driver.trend, 'improving');

    // The same rows with the halves swapped in time: the change is the
    // same size the other way, and the trend is worsening.
    const reversed = assessDriver([
        week(7, 78, 2), week(6, 84, 1), week(5, 81, 3), week(4, 87, 2),
        week(3, 60, 2), week(2, 66, 1), week(1, 63, 3), week(0, 69, 2),
    ], now);
    assert.equal(reversed.trendChange, -18);
    assert.equal(reversed.trend, 'worsening');

    // A week older than both halves is no part of the trend.
    const withOldWeek = assessDriver([week(20, 30, 5), ...before, ...latest], now);
    assert.equal(withOldWeek.trendChange, expectedChange);
    assert.equal(withOldWeek.trend, 'improving');

    // A small move is steady: the last half averages 1 point above the
    // half before, under the 3-point step.
    const steady = assessDriver([
        week(6, 66, 2), week(5, 62, 2), week(3, 66, 2), week(1, 64, 2),
    ], now);
    assert.equal(steady.trendChange, 1);
    assert.equal(steady.trend, 'steady');
});
