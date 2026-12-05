import assert from 'node:assert/strict';
import test from 'node:test';
import { assessDriver, riskGroupFor, riskRules, weeksAgo, type WeeklyAverage } from '../src/services/driver-risk.ts';

// AB#123. "Now" is Wednesday 25 Nov 2026, noon in Toronto: this week's
// Monday is 23 Nov. Stored week starts are Monday midnight in Toronto.
const now = Date.parse('2026-11-25T12:00:00-05:00');
const monday = (weeksBack: number) => {
    const date = new Date(Date.UTC(2026, 10, 23 - 7 * weeksBack));
    // Every week used below is in standard time (after 1 Nov) unless a test says otherwise.
    return new Date(date.getTime() + 5 * 3_600_000).toISOString();
};
const week = (weeksBack: number, averageScore: number, tripCount: number): WeeklyAverage =>
    ({ weekStart: monday(weeksBack), averageScore, tripCount });

test('weeksAgo counts calendar weeks in Toronto', () => {
    assert.equal(weeksAgo('2026-11-23T00:00:00-05:00', now), 0);
    assert.equal(weeksAgo('2026-11-16T00:00:00-05:00', now), 1);
    // The form PostgREST returns.
    assert.equal(weeksAgo('2026-11-16T05:00:00+00:00', now), 1);
    // Sunday 23:59 Toronto is still that week; Monday 00:00 starts the next.
    assert.equal(weeksAgo('2026-11-23T00:00:00-05:00', Date.parse('2026-11-29T23:59:59-05:00')), 0);
    assert.equal(weeksAgo('2026-11-23T00:00:00-05:00', Date.parse('2026-11-30T00:00:00-05:00')), 1);
});

test('weeksAgo is not shifted by daylight saving changes', () => {
    // Spring forward (8 Mar 2026): the week before is 6 days 23 hours earlier.
    const springNow = Date.parse('2026-03-09T00:30:00-04:00');
    assert.equal(weeksAgo('2026-03-09T00:00:00-04:00', springNow), 0);
    assert.equal(weeksAgo('2026-03-02T00:00:00-05:00', springNow), 1);
    // Fall back (1 Nov 2026): the week before is 7 days 1 hour earlier.
    const fallNow = Date.parse('2026-11-02T00:30:00-05:00');
    assert.equal(weeksAgo('2026-11-02T00:00:00-05:00', fallNow), 0);
    assert.equal(weeksAgo('2026-10-26T00:00:00-04:00', fallNow), 1);
});

test('risk groups follow report Section 4 on the whole number shown', () => {
    for (const [score, group] of [
        [100, 'low'], [85, 'low'], [84.5, 'low'], [84.49, 'medium'],
        [70, 'medium'], [69.5, 'medium'], [69.49, 'high'], [0, 'high'],
    ] as const) {
        assert.equal(riskGroupFor(score), group, `score ${score}`);
    }
});

test('no scored trips gives no score, group or trend', () => {
    assert.deepEqual(assessDriver([], now), {
        recentScore: null, shownScore: null, riskGroup: null, trend: null, trendChange: null, tripCount: 0,
    });
    // A stored week with no trips (the current week before any driving) counts as nothing.
    assert.equal(assessDriver([week(0, 0, 0)], now).recentScore, null);
});

test('a week counts half as much 4 weeks later', () => {
    // This week: 1 trip averaging 60. Four weeks ago: 2 trips averaging 90,
    // weighted 2 × 0.5 = 1. Equal weights give 75.
    const risk = assessDriver([week(4, 90, 2), week(0, 60, 1)], now);
    assert.equal(risk.recentScore, 75);
    assert.equal(risk.riskGroup, 'medium');
    assert.equal(risk.tripCount, 3);
});

test('recent driving moves the group: an old good record does not hide a bad month', () => {
    const risk = assessDriver([
        week(20, 98, 10), week(16, 97, 10), week(12, 96, 10),
        week(3, 55, 3), week(2, 60, 3), week(1, 58, 3), week(0, 50, 2),
    ], now);
    assert.equal(risk.riskGroup, 'high');
    // A plain average of the same trips would be about 86, low risk.
    const plain = (98 * 10 + 97 * 10 + 96 * 10 + 55 * 3 + 60 * 3 + 58 * 3 + 50 * 2) / 41;
    assert.equal(riskGroupFor(plain), 'low');
});

test('fewer than 3 scored trips gives a score but no group', () => {
    const risk = assessDriver([week(0, 40, 2)], now);
    assert.equal(risk.recentScore, 40);
    assert.equal(risk.riskGroup, null);
    assert.equal(assessDriver([week(0, 40, 3)], now).riskGroup, 'high');
});

test('only the last 52 weeks count, and a future week never does', () => {
    assert.equal(riskRules.windowWeeks, 52);
    assert.equal(assessDriver([week(52, 10, 5)], now).recentScore, null);
    assert.equal(assessDriver([week(51, 10, 5)], now).recentScore, 10);
    assert.equal(assessDriver([week(-1, 10, 5), week(0, 90, 5)], now).recentScore, 90);
});

test('trend compares the last 4 weeks with the 4 before', () => {
    const before = [week(7, 70, 1), week(5, 70, 2)];
    const improving = assessDriver([...before, week(3, 80, 1), week(0, 80, 2)], now);
    assert.equal(improving.trend, 'improving');
    assert.equal(improving.trendChange, 10);

    const worsening = assessDriver([...before, week(1, 67, 3)], now);
    assert.equal(worsening.trend, 'worsening');
    assert.equal(worsening.trendChange, -3);

    const steady = assessDriver([...before, week(1, 72.99, 3)], now);
    assert.equal(steady.trend, 'steady');
    assert.equal(steady.trendChange, 2.99);
});

test('the trend label always matches the returned change', () => {
    const before = [week(7, 70, 1), week(5, 70, 2)];
    // A true change of 2.996 is returned as 3.00, so it is labelled improving,
    // never "3.00, steady".
    const rounded = assessDriver([...before, week(1, 72.996, 3)], now);
    assert.equal(rounded.trendChange, 3);
    assert.equal(rounded.trend, 'improving');
});

test('trend averages each half by trips, not by weeks', () => {
    // Last 4 weeks: one trip at 40 and three at 80 is 70, not (40 + 80) / 2.
    const risk = assessDriver([week(6, 70, 3), week(2, 40, 1), week(1, 80, 3)], now);
    assert.equal(risk.trendChange, 0);
    assert.equal(risk.trend, 'steady');
});

test('no trend when either half has fewer than 3 trips', () => {
    assert.equal(assessDriver([week(5, 70, 2), week(1, 90, 5)], now).trend, null);
    assert.equal(assessDriver([week(5, 70, 5), week(1, 90, 2)], now).trend, null);
    // Week 8 is outside both halves.
    assert.equal(assessDriver([week(8, 70, 5), week(1, 90, 5)], now).trend, null);
});

test('the group is always the group of the score returned, never of a hidden decimal', () => {
    // 2000 mixes of scores and weights, many landing near a boundary:
    // the group must match the returned 2-decimal score every time.
    for (let i = 0; i < 2000; i++) {
        const older = 60 + (i * 7.31) % 40;
        const latest = 60 + (i * 3.17) % 40;
        const risk = assessDriver([week(i % 9, older, 1 + (i % 4)), week(0, latest, 2)], now);
        assert.equal(risk.riskGroup, riskGroupFor(risk.recentScore!), `case ${i}`);
        // shownScore is the whole number of the returned score, and sets the group.
        assert.equal(risk.shownScore, Math.round(risk.recentScore!), `case ${i}`);
        assert.equal(risk.riskGroup, riskGroupFor(risk.shownScore!), `case ${i}`);
    }
});
