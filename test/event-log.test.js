'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { trimEventLog, MAX_PROBLEM_ENTRIES, MAX_TEST_ENTRIES } = require('../lib/eventLog');

const many = (type, count, from = 0) => Array.from({ length: count }, (_, i) => ({ type, ts: from - i }));

describe('trimEventLog', () => {
  it('leaves a short log untouched', () => {
    const log = [...many('autoTestHeal', 3), ...many('notReporting', 2)];
    assert.deepStrictEqual(trimEventLog(log), log);
  });

  it('auto-tests never push out problems', () => {
    const log = [...many('autoTestHeal', 500), ...many('unavailable', 150)];
    const kept = trimEventLog(log);
    assert.strictEqual(kept.filter((e) => e.type === 'unavailable').length, 150);
    assert.strictEqual(kept.filter((e) => e.type === 'autoTestHeal').length, MAX_TEST_ENTRIES);
  });

  it('caps problems, keeps the newest and the order', () => {
    const kept = trimEventLog(many('notReporting', 250, 1000));
    assert.strictEqual(kept.length, MAX_PROBLEM_ENTRIES);
    assert.strictEqual(kept[0].ts, 1000);
    assert.ok(kept.every((e, i) => i === 0 || e.ts < kept[i - 1].ts));
  });

  it('all three test types share one cap', () => {
    const log = [...many('testSuccess', 60), ...many('testFailure', 60), ...many('autoTestHeal', 60)];
    assert.strictEqual(trimEventLog(log).length, MAX_TEST_ENTRIES);
  });
});
