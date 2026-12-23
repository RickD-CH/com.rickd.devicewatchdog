'use strict';

// Regression tests for the code review of v1.9.65 (fixed in v1.9.66). They run the real onInit
// against a fake Homey, because these bugs sat between the parts the other tests cover.

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

let apiFactory;
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { App: class {} };
  if (request === 'homey-api') return { HomeyAPI: { createAppAPI: async () => apiFactory() } };
  return realLoad.call(this, request, ...rest);
};
delete require.cache[require.resolve('../app')];
const DeviceWatchdogApp = require('../app');

Module._load = realLoad;

const { DEFAULT_CONFIG } = require('../lib/defaults');
const { applyRulePatch, sanitizeRule } = require('../lib/rules');

const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locales', 'en.json'), 'utf8'));
const realDateNow = Date.now;
// eslint-disable-next-line mocha/no-top-level-hooks
afterEach(() => {
  Date.now = realDateNow;
});

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const BASE = 1.8e12;
let now = BASE;
const iso = (ms) => new Date(ms).toISOString();

function makeDevice(id, caps, extra = {}) {
  return {
    id, name: id, zone: 'z', available: true, ownerUri: 'homey:app:x', capabilities: Object.keys(caps), capabilitiesObj: caps, ...extra,
  };
}

function makeApi(devices, fail = {}) {
  const listeners = [];
  return {
    listeners,
    devices: {
      getDevices: async () => {
        if (fail.list) throw new Error('not ready');
        return { ...devices };
      },
      getDevice: async ({ id }) => devices[id],
      connect: async () => {
        if (fail.connect) throw new Error('socket');
      },
      isConnected: () => true,
      on: (event, fn) => listeners.push(fn),
    },
    zones: { getZones: async () => ({ z: { id: 'z', name: 'Zone' } }) },
    apps: { getApps: async () => ({}) },
  };
}

async function startApp({
  api, config = {}, rules = [], stored = {},
}) {
  Date.now = () => now;
  apiFactory = () => api;
  const timers = [];
  const timeline = [];
  const counts = {};
  const settings = { ...stored, config: { ...DEFAULT_CONFIG, timelineNotifications: true, ...config }, rules };
  const add = (fn, ms, every) => {
    const timer = {
      fn, at: now + ms, every, active: true,
    };
    timers.push(timer);
    return timer;
  };
  const clear = (timer) => {
    if (timer) timer.active = false;
  };
  const card = () => {
    const c = {
      registerRunListener: () => c, registerArgumentAutocompleteListener: () => c, on: () => c, getArgumentValues: async () => [], trigger: async () => {},
    };
    return c;
  };

  const app = new DeviceWatchdogApp();
  app.log = () => {};
  app.error = () => {};
  app.homey = {
    manifest: { id: 'com.rickd.devicewatchdog' },
    on: () => {},
    clock: { getTimezone: () => 'Europe/Zurich' },
    i18n: { getLanguage: () => 'en' },
    setTimeout: (fn, ms) => add(fn, ms),
    setInterval: (fn, ms) => add(fn, ms, ms),
    clearTimeout: clear,
    clearInterval: clear,
    settings: {
      get: (key) => settings[key],
      set: (key, value) => {
        settings[key] = JSON.parse(JSON.stringify(value));
      },
    },
    notifications: { createNotification: async ({ excerpt }) => timeline.push(excerpt) },
    drivers: {
      getDriver: () => ({
        getDevices: () => [{
          updateCounts: async (c) => Object.assign(counts, c), syncAlarmCapability: async () => {},
        }],
      }),
    },
    flow: { getActionCard: card, getTriggerCard: card, getConditionCard: card },
    __: (key, vars) => {
      let text = key.split('.').reduce((o, k) => (o ? o[k] : undefined), en) || key;
      Object.entries(vars || {}).forEach(([k, v]) => {
        text = text.split(`__${k}__`).join(v);
      });
      return text;
    },
  };

  let scans = 0;
  const runScanInternal = app._runScanInternal.bind(app);
  app._runScanInternal = (source) => {
    scans += 1;
    return runScanInternal(source);
  };

  const nextTimer = (end) => timers.filter((t) => t.active && t.at <= end).sort((a, b) => a.at - b.at)[0];
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const advance = async (ms) => {
    const end = now + ms;
    for (let next = nextTimer(end); next; next = nextTimer(end)) {
      now = next.at;
      if (next.every) next.at += next.every;
      else next.active = false;
      next.fn();
      // eslint-disable-next-line no-await-in-loop
      for (let i = 0; i < 3; i += 1) await settle();
    }
    now = end;
  };

  await app.onInit();
  return {
    app, advance, timeline, counts, settings, scanCount: () => scans,
  };
}

const rule = (id, fields) => sanitizeRule({
  id: `r-${id}`, matchType: 'id', matchValue: id, label: id, ...fields,
});

describe('saving does not disturb the automatic scan', () => {
  const device = () => ({ a: makeDevice('a', { onoff: { value: true, lastUpdated: iso(now) } }) });

  test('a pause Flow that runs more often than the interval does not stop the scans', async () => {
    const ctx = await startApp({ api: makeApi(device()) });
    for (let i = 0; i < 12; i += 1) {
      await ctx.advance(30 * MINUTE);
      await ctx.app.pauseDevice('a', `2099-01-${10 + i}`);
    }
    assert.ok(ctx.scanCount() >= 5, `only ${ctx.scanCount()} scans in 6 hours`);
  });

  test('a save during the startup grace period keeps the pending first scan', async () => {
    const ctx = await startApp({ api: makeApi(device()), config: { startupGraceMinutes: 10 } });
    await ctx.app.saveConfig({ config: { ...ctx.app.config, scanIntervalMinutes: 5 } });
    await ctx.advance(9 * MINUTE);
    assert.equal(ctx.scanCount(), 0);
    await ctx.advance(2 * MINUTE);
    assert.equal(ctx.scanCount(), 1);
    await ctx.advance(5 * MINUTE);
    assert.equal(ctx.scanCount(), 2); // the new interval applies
  });

  test('a changed interval and switching it off take effect right away', async () => {
    const ctx = await startApp({ api: makeApi(device()), config: { startupGraceMinutes: 0 } });
    await ctx.app.saveConfig({ config: { ...ctx.app.config, scanIntervalMinutes: 10 } });
    await ctx.advance(30 * MINUTE);
    assert.equal(ctx.scanCount(), 4);
    await ctx.app.saveConfig({ config: { ...ctx.app.config, scanIntervalEnabled: false } });
    await ctx.advance(5 * HOUR);
    assert.equal(ctx.scanCount(), 4);
  });
});

describe('a deleted device', () => {
  test('no longer counts as low battery after two scans, but one hiccup is survived', async () => {
    const devices = {
      bat: makeDevice('bat', { measure_battery: { value: 5, lastUpdated: iso(now) }, onoff: { value: true, lastUpdated: iso(now) } }),
    };
    const { bat } = devices;
    const ctx = await startApp({ api: makeApi(devices), config: { scanIntervalEnabled: false } });
    await ctx.app.runScan('test');
    assert.equal(ctx.counts.lowBatteryCount, 1);

    delete devices.bat;
    await ctx.app.runScan('test');
    assert.equal(ctx.counts.lowBatteryCount, 1);
    devices.bat = bat;
    await ctx.app.runScan('test');
    delete devices.bat;
    await ctx.app.runScan('test');
    assert.equal(ctx.counts.lowBatteryCount, 1);

    await ctx.app.runScan('test');
    assert.equal(ctx.counts.lowBatteryCount, 0);
    assert.equal(ctx.counts.problemCount, 0);
    assert.deepEqual(ctx.settings.flagState.lowBatteryConfirmed, []);
  });
});

describe('a failed start is finished later', () => {
  const offlineDevice = () => makeDevice('off', { onoff: { value: true, lastUpdated: iso(now) } }, { available: false });

  for (const step of ['list', 'connect']) {
    test(`${step} fails first: live updates arrive and an offline device is counted`, async () => {
      const fail = { [step]: true };
      const api = makeApi({ off: offlineDevice() }, fail);
      const ctx = await startApp({ api, config: { scanIntervalEnabled: false } });
      fail[step] = false;
      await ctx.advance(6 * MINUTE);
      assert.equal(api.listeners.length, 1);
      assert.equal(ctx.app._countUnavailable(), 1);
    });
  }
});

describe('auto-test and the reporting statistics', () => {
  test('the test\'s own timestamp never counts, a real report afterwards does', async () => {
    const start = now;
    const devices = { s: makeDevice('s', { onoff: { value: true, lastUpdated: iso(now) } }) };
    devices.s.setCapabilityValue = async () => {
      devices.s.capabilitiesObj.onoff.lastUpdated = iso(now);
    };
    const ctx = await startApp({ api: makeApi(devices), rules: [rule('s', { autoTestOnStale: true })] });
    await ctx.advance(5 * 24 * HOUR);
    assert.notEqual(devices.s.capabilitiesObj.onoff.lastUpdated, iso(start)); // it was tested
    assert.equal(ctx.app._updateStats.s.entries.length, 1);

    // The mark survives an app restart.
    const restarted = await startApp({ api: makeApi(devices), rules: ctx.settings.rules, stored: ctx.settings });
    await restarted.advance(HOUR);
    assert.equal(restarted.app._updateStats.s.entries.length, 1);

    devices.s.capabilitiesObj.onoff.lastUpdated = iso(now);
    await restarted.advance(HOUR);
    assert.equal(restarted.app._updateStats.s.entries.length, 2);
    assert.ok(restarted.app._updateStats.s.maxGapMs > 5 * 24 * HOUR);
  });
});

test('timeline "reporting again" counts only the devices it names', async () => {
  const devices = {};
  for (const id of ['a', 'b']) devices[id] = makeDevice(id, { onoff: { value: 1, lastUpdated: iso(now - 30 * HOUR) } });
  const ctx = await startApp({ api: makeApi(devices), config: { scanIntervalEnabled: false }, rules: [rule('b', { excludeFromNotReporting: true })] });
  await ctx.app.runScan('test');
  for (const device of Object.values(devices)) device.capabilitiesObj.onoff.lastUpdated = iso(now);
  await ctx.app.runScan('test');
  assert.equal(ctx.timeline.at(-1), en.backend.timelineReportingAgain.replace('__count__', '1').replace('__devices__', 'a'));
});

test('the "Test device" Flow card offers devices with a sub-capability like onoff.siren', async () => {
  const ctx = await startApp({
    api: makeApi({
      siren: makeDevice('siren', { 'onoff.siren': { value: false, lastUpdated: iso(now) } }),
      sensor: makeDevice('sensor', { alarm_motion: { value: false, lastUpdated: iso(now) } }),
    }),
  });
  assert.deepEqual((await ctx.app._testableDeviceAutocomplete('')).map((d) => d.id), ['siren']);
});

describe('settings page saves only its own changes', () => {
  // The page's own functions, taken from the HTML.
  const makePage = (rules) => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'settings', 'index.html'), 'utf8');
    const source = html.slice(html.indexOf('var syncedRules = [];'), html.indexOf('function getDeviceRule(id)'));
    // eslint-disable-next-line no-new-func
    const page = new Function(`var state = { rules: [] }; ${source}; return { state: state, adoptRules: adoptRules, rulePatch: rulePatch, hasUnsavedRules: hasUnsavedRules };`)();
    page.adoptRules(JSON.parse(JSON.stringify(rules)));
    return page;
  };
  const byDevice = (rules, id) => rules.find((r) => r.matchValue === id);

  test('nothing edited = empty patch', () => {
    const page = makePage([rule('a', { excludeAll: true })]);
    assert.equal(page.hasUnsavedRules(), false);
    assert.deepEqual(page.rulePatch(), { upsert: [], remove: [] });
  });

  test('a pause set by a Flow survives an edit of the same and of another device', async () => {
    const before = [rule('a', { notReportingHours: 48 }), rule('b', { excludeBattery: true })];
    const page = makePage(before);
    const ctx = await startApp({ api: makeApi({ a: makeDevice('a', {}), b: makeDevice('b', {}), c: makeDevice('c', {}) }), rules: before });
    for (const id of ['a', 'b', 'c']) await ctx.app.pauseDevice(id, '2099-01-01');

    byDevice(page.state.rules, 'a').notReportingHours = 72;
    const saved = await ctx.app.saveConfig({ rulePatch: page.rulePatch() });
    assert.equal(byDevice(saved.rules, 'a').notReportingHours, 72);
    for (const id of ['a', 'b', 'c']) assert.equal(byDevice(saved.rules, id).pausedUntil, '2099-01-01');
  });

  test('clearing and removing on the page still work', () => {
    const current = [rule('a', { pausedUntil: '2099-01-01', excludeBattery: true }), rule('b', { excludeAll: true })];
    const page = makePage(current);
    page.state.rules[0].pausedUntil = null;
    page.state.rules = page.state.rules.filter((r) => r.matchValue !== 'b');
    const result = applyRulePatch(current, page.rulePatch());
    assert.equal(result.length, 1);
    assert.equal(result[0].pausedUntil, null);
    assert.equal(result[0].excludeBattery, true);
  });

  test('a rule removed on the page keeps only a pause that a Flow set meanwhile', () => {
    const page = makePage([rule('a', { excludeAll: true })]);
    page.state.rules = [];
    const [kept] = applyRulePatch([rule('a', { excludeAll: true, pausedUntil: '2099-01-01' })], page.rulePatch()).map(sanitizeRule);
    assert.equal(kept.pausedUntil, '2099-01-01');
    assert.equal(kept.excludeAll, false);
  });

  test('page and Flow both create a rule for the same device: one rule with both changes', () => {
    const page = makePage([]);
    page.state.rules.push({ ...rule('a', { excludeBattery: true }), id: 'r-page' });
    const result = applyRulePatch([{ ...rule('a', { pausedUntil: '2099-01-01' }), id: 'r-flow' }], page.rulePatch());
    assert.equal(result.length, 1);
    assert.equal(result[0].id, 'r-flow');
    assert.equal(result[0].excludeBattery, true);
    assert.equal(result[0].pausedUntil, '2099-01-01');
  });

  test('a malformed patch changes nothing', () => {
    const rules = [rule('a', { excludeAll: true })];
    assert.deepEqual(applyRulePatch(rules, { upsert: 'x', remove: [null] }), rules);
  });
});
