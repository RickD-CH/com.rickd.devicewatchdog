'use strict';

// Entries about a device test. They get their own cap: a few devices that need regular
// auto-tests would otherwise push the actual problems out of the log.
const TEST_EVENT_TYPES = ['testSuccess', 'testFailure', 'autoTestHeal'];

const MAX_PROBLEM_ENTRIES = 200;
const MAX_TEST_ENTRIES = 100;

/**
 * Keeps the newest entries of each kind, in the original (newest first) order.
 *
 * @param {object[]} entries - newest first
 * @returns {object[]}
 */
function trimEventLog(entries) {
  let problems = 0;
  let tests = 0;
  return entries.filter((entry) => {
    if (TEST_EVENT_TYPES.includes(entry.type)) {
      tests += 1;
      return tests <= MAX_TEST_ENTRIES;
    }
    problems += 1;
    return problems <= MAX_PROBLEM_ENTRIES;
  });
}

module.exports = {
  trimEventLog, TEST_EVENT_TYPES, MAX_PROBLEM_ENTRIES, MAX_TEST_ENTRIES,
};
