import assert from 'node:assert/strict';
import test from 'node:test';
import { loadScoreAlertConfig } from '../src/config/score-alert-config.ts';

test('score alerts use agreed defaults without overrides', () => {
    assert.deepEqual(loadScoreAlertConfig({}), {
        windowDays: 30, changePercent: 10, lowScoreFloor: 70,
    });
});

test('environment variables override the defaults', () => {
    assert.deepEqual(loadScoreAlertConfig({
        SCORE_ALERT_WINDOW_DAYS: '60',
        SCORE_ALERT_CHANGE_PERCENT: '15',
        SCORE_ALERT_LOW_SCORE_FLOOR: '65',
    }), { windowDays: 60, changePercent: 15, lowScoreFloor: 65 });
});

test('one override leaves the other defaults intact', () => {
    assert.deepEqual(loadScoreAlertConfig({
        SCORE_ALERT_CHANGE_PERCENT: '12.5',
    }), { windowDays: 30, changePercent: 12.5, lowScoreFloor: 70 });
});

test('invalid overrides are rejected', () => {
    const invalid = {
        SCORE_ALERT_WINDOW_DAYS: ['', 'abc', 'Infinity', '0', '-1', '2.5', '366'],
        SCORE_ALERT_CHANGE_PERCENT: ['', 'abc', 'Infinity', '0', '-1'],
        SCORE_ALERT_LOW_SCORE_FLOOR: ['', 'abc', 'Infinity', '-1', '101'],
    };
    for (const [name, values] of Object.entries(invalid)) {
        for (const value of values) {
            assert.throws(
                () => loadScoreAlertConfig({ [name]: value }),
                Error,
                `${name}=${value}`,
            );
        }
    }
});

test('loading config returns independent copies', () => {
    const config = loadScoreAlertConfig({});
    config.windowDays = 7;
    assert.equal(loadScoreAlertConfig({}).windowDays, 30);
});
