import assert from 'node:assert/strict';
import test from 'node:test';
import { createTripResultHandler } from '../src/services/trip-result.ts';
import { calculateTripScore } from '../src/services/trip-scoring.ts';
import { config as knownTripConfig, expectedDistanceKm, tripSamples } from '../src/lib/speed-limit-scoring-proof.ts';
import type { StoredTripResult } from '../src/repositories/trip-result-repository.ts';
import type { StoredTripScoringResult } from '../src/repositories/trip-scoring-result-repository.ts';
import type { TripAccess } from '../src/types/auth.ts';

// AB#134: the proving test for Story 131. Each case below is a
// stored scoring audit (the quality record save_trip_band_scoring_result
// stored, AB#132) paired with the stored score the scorer's own
// rule produced from it (src/services/trip-scoring.ts: the weighted
// mean, rounded once, clamped so a positive mean shows at least 1).
// The handler is run for real, and the returned breakdown is checked
// against both figures: the band deductions add up to the total
// exactly, and the total is 100 minus the UNROUNDED weighted score
// exactly, so 100 - totalDeduction recovers the unrounded score
// from the return alone. Against the stored score the agreement
// is the rounding's: exact when the unrounded score is whole,
// within half a point when it was rounded, and wider only in the
// clamp case, which its own test names. The task's title, read
// exactly (the deductions add up to 100 minus the stored score),
// cannot hold for every trip; these tests prove the statement
// the stored data supports and measure the title's distance
// from it, case by case, instead of hiding it.

const access: TripAccess = { userId: 'user-a', accessToken: 'token-a' };
const signedIn = async () => ({ ok: true as const, access });

const tripId = '123e4567-e89b-42d3-a456-426614174000';
const request = () => new Request(`https://example.test/api/trip-result?tripId=${tripId}`);

interface AuditCase {
    storedScore: number;
    titleDifference: number;
    audit: StoredTripScoringResult;
}

const handlerFor = ({ storedScore, audit }: AuditCase) => createTripResultHandler(
    (_access, id) => Promise.resolve(scoredTrip(id, storedScore)),
    async () => audit,
    signedIn,
);

const scoredTrip = (id: string, storedScore: number): StoredTripResult => ({
    trip_id: id,
    start_time: '2026-11-09T14:00:00.000Z',
    end_time: '2026-11-09T14:30:00.000Z',
    status: 'Completed',
    distance_km: 12.5,
    trip_score: storedScore,
});

async function proveCase(auditCase: AuditCase) {
    const response = await handlerFor(auditCase)(request());
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.score, auditCase.storedScore);
    const breakdown = body.scoreBreakdown;
    assert.ok(breakdown, 'a Completed scored trip with a stored audit returns a breakdown');
    assert.equal(breakdown.speedingEvents, auditCase.audit.speeding_events);
    assert.equal(breakdown.evaluatedSeconds, auditCase.audit.quality!.evaluatedSeconds);
    const seconds = breakdown.bands.reduce((total: number, band: { seconds: number }) => total + band.seconds, 0);
    assert.equal(seconds, breakdown.evaluatedSeconds);
    const total = breakdown.bands.reduce((total: number, band: { deduction: number }) => total + band.deduction, 0);
    assert.ok(Math.abs(total - breakdown.totalDeduction) < 1e-9,
        'the band deductions add up to the total deduction');
    const unrounded = auditCase.audit.quality!.weightedScore / auditCase.audit.quality!.evaluatedSeconds;
    assert.ok(Math.abs(breakdown.totalDeduction - (100 - unrounded)) < 1e-9,
        'the total deduction is 100 minus the unrounded weighted score');
    assert.ok(Math.abs((100 - breakdown.totalDeduction) - unrounded) < 1e-9,
        'the unrounded score is recoverable from the return');
    assert.ok(Math.abs(Math.abs(breakdown.totalDeduction - (100 - auditCase.storedScore)) - auditCase.titleDifference) < 1e-9,
        'the distance from 100 minus the stored score is the one this case names');
    return breakdown;
}

test('AB#134: the deductions add up to 100 minus the stored score when the stored score is exact', async () => {
// AB#132's fixture audit: 60 seconds at 100, 25 at 80 and 15 at
// 60 over 100 evaluated seconds; deductions 0, 5 and 6, total 11,
// and the unrounded score is 89 itself, so the title's reading
// holds to the point.
    const breakdown = await proveCase({
        storedScore: 89,
        titleDifference: 0,
        audit: {
            speeding_events: 2,
            quality: {
                evaluatedSeconds: 100,
                weightedScore: 8900,
                timeByScore: [
                    { score: 100, seconds: 60 },
                    { score: 80, seconds: 25 },
                    { score: 60, seconds: 15 },
                ],
            },
        },
    });
    assert.deepEqual(breakdown.bands, [
        { readingScore: 100, seconds: 60, deduction: 0 },
        { readingScore: 80, seconds: 25, deduction: 5 },
        { readingScore: 60, seconds: 15, deduction: 6 },
    ]);
    assert.equal(breakdown.totalDeduction, 11);
});

test('AB#134: a rounded stored score: the deductions add up to 100 minus the unrounded score, within the rounding of the title', async () => {
// An audit on the known trip's totals (docs/per-limit-scoring.md:
// weightedScore 4460 over 67 evaluated seconds, a weighted mean
// of about 66.57, stored rounded as 67). Deductions: 0,
// 20 * 2 / 67, 40 * 5 / 67 and 100 * 20 / 67, total 2240 / 67,
// about 33.43. 100 minus the stored score is 33; the title's
// reading misses by 2240 / 67 - 33, about 0.43, which is the
// rounding and nothing else.
    const breakdown = await proveCase({
        storedScore: 67,
        titleDifference: 2240 / 67 - 33,
        audit: {
            speeding_events: 3,
            quality: {
                evaluatedSeconds: 67,
                weightedScore: 4460,
                timeByScore: [
                    { score: 100, seconds: 40 },
                    { score: 80, seconds: 2 },
                    { score: 60, seconds: 5 },
                    { score: 0, seconds: 20 },
                ],
            },
        },
    });
    assert.ok(Math.abs(breakdown.totalDeduction - 2240 / 67) < 1e-9);
});

test('AB#134: a clamped stored score: the difference is the clamp, named, not hidden', async () => {
// A positive mean under 1: weightedScore 400 over 1000 evaluated
// seconds is an unrounded 0.4, which the scorer stores as 1
// (the clamp at trip-scoring.ts line 183). The total deduction
// is 99.6, so the title's reading (100 - 1 = 99) misses by 0.6,
// more than the half point rounding alone can explain: the
// extra is the clamp lifting 0.4 to 1, and this test measures
// it as exactly that rather than smoothing it into a tolerance.
    const breakdown = await proveCase({
        storedScore: 1,
        titleDifference: 0.6,
        audit: {
            speeding_events: 1,
            quality: {
                evaluatedSeconds: 1000,
                weightedScore: 400,
                timeByScore: [
                    { score: 100, seconds: 4 },
                    { score: 0, seconds: 996 },
                ],
            },
        },
    });
    assert.ok(Math.abs(breakdown.totalDeduction - 99.6) < 1e-9);
});

test('AB#134: an entirely zero-rated trip: the deductions add up to the full 100 and the stored score is 0', async () => {
// The scorer's other special case (trip-scoring.ts line 183):
// an unrounded score of exactly 0 is stored as 0, not clamped
// to 1, so the title's reading holds to the point again.
    const breakdown = await proveCase({
        storedScore: 0,
        titleDifference: 0,
        audit: {
            speeding_events: 5,
            quality: {
                evaluatedSeconds: 100,
                weightedScore: 0,
                timeByScore: [
                    { score: 0, seconds: 100 },
                ],
            },
        },
    });
    assert.equal(breakdown.totalDeduction, 100);
});

test('AB#134: the known trip scored by the real scorer: the breakdown matches what the scorer stored', async () => {
// The specific trip: the documented known trip of
// src/lib/speed-limit-scoring-proof.ts (the AB#110 fixture),
// 50 GPS readings on a six-reading speed pattern repeated
// eight times plus two closing readings, scored with that
// file's own config (tolerance 5 km/h; reading scores 80, 60,
// 40 and 0 for 0, 16, 30 and 50 km/h over the limit) over its
// documented distance of 0.5 km. The scorer's own figures for
// it: 67 evaluated seconds, weightedScore 4460, an unrounded
// score of 4460 / 67, about 66.57, stored rounded as 67, and
// 16 speeding events. Time by reading score: 23 seconds at
// 100, 12 each at 80, 60 and 40, and 8 at 0. The breakdown
// the handler must return from that stored audit: deductions
// of 0, 20 * 12 / 67 (about 3.58), 40 * 12 / 67 (about 7.16),
// 60 * 12 / 67 (about 10.75) and 100 * 8 / 67 (about 11.94),
// a total deduction of 2240 / 67, about 33.43, which is 100
// minus the unrounded score exactly; against the stored 67
// the title's reading misses by about 0.43, the rounding, as
// the hand-written case above already names. Unlike the cases
// above, nothing here is written by hand: the audit fed to
// the handler is the scorer's real output on the real
// samples, so the returned breakdown is checked against what
// the scorer itself stored, band by band.
    const scored = calculateTripScore(
        { tripId, distanceKm: expectedDistanceKm, samples: tripSamples(tripId) },
        knownTripConfig,
    );
    if (scored.scoringStatus !== 'Scored') assert.fail('the known trip must score');
    assert.equal(scored.score, 67);
    assert.equal(scored.speedingEvents, 16);
    assert.equal(scored.quality.evaluatedSeconds, 67);
    assert.equal(scored.quality.weightedScore, 4460);
    assert.deepEqual(scored.quality.timeByScore, [
        { score: 100, seconds: 23 },
        { score: 80, seconds: 12 },
        { score: 60, seconds: 12 },
        { score: 40, seconds: 12 },
        { score: 0, seconds: 8 },
    ]);
    const breakdown = await proveCase({
        storedScore: scored.score,
        titleDifference: 2240 / 67 - 33,
        audit: {
            speeding_events: scored.speedingEvents,
            quality: {
                evaluatedSeconds: scored.quality.evaluatedSeconds,
                weightedScore: scored.quality.weightedScore,
                timeByScore: scored.quality.timeByScore,
            },
        },
    });
    assert.equal(breakdown.bands.length, scored.quality.timeByScore.length);
    scored.quality.timeByScore.forEach((entry, index) => {
        const band = breakdown.bands[index];
        assert.equal(band.readingScore, entry.score);
        assert.equal(band.seconds, entry.seconds);
        const expected = (100 - entry.score) * entry.seconds / scored.quality.evaluatedSeconds;
        assert.ok(Math.abs(band.deduction - expected) < 1e-9,
            'each band deduction is the scorer-implied share of the lost points');
    });
    assert.ok(Math.abs(breakdown.totalDeduction - 2240 / 67) < 1e-9);
});