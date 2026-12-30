/**
 * The timed sync: defaults for old settings, period maths, tick behaviour. No network.
 *
 *   node test/interval.mjs
 */
import assert from 'node:assert/strict';
import { SolidSyncPlugin, migrateSettings, syncIntervalMs } from './sync.bundle.mjs';

// An old data.json has no key and gets 10; a saved 0 stays off; junk falls back.
assert.equal(migrateSettings({ pods: [] }).syncEveryMinutes, 10);
assert.equal(migrateSettings({ syncEveryMinutes: 0 }).syncEveryMinutes, 0);
assert.equal(migrateSettings({ syncEveryMinutes: 30 }).syncEveryMinutes, 30);
assert.equal(migrateSettings({ syncEveryMinutes: null }).syncEveryMinutes, 10);

assert.equal(syncIntervalMs(10), 600_000);
assert.equal(syncIntervalMs(0), 0, '0 is off');
assert.equal(syncIntervalMs(-3), 0);
assert.equal(syncIntervalMs(NaN), 0);
assert.equal(syncIntervalMs(0.01), 60_000, 'never faster than once a minute');

// Intervals recorded, fired by hand.
const intervals = new Map();
let nextId = 1;
globalThis.window = {
	setInterval: (fn, ms) => (intervals.set(nextId, { fn, ms }), nextId++),
	clearInterval: (id) => intervals.delete(id),
	setTimeout: () => 0,
	clearTimeout: () => {},
};
let layoutReady;
const app = {
	vault: { adapter: { exists: async () => false }, on: () => ({}) },
	workspace: { onLayoutReady: (cb) => (layoutReady = cb) },
};
const plugin = new SolidSyncPlugin(app);
plugin.data = { pods: [{ url: 'http://127.0.0.1:9/a/', folder: 'x' }] };
await plugin.onload();
assert.equal(intervals.size, 0, 'no timer before layout-ready');
layoutReady();
assert.equal(intervals.size, 1);
assert.equal([...intervals.values()][0].ms, 600_000, 'old data gets the 10 minute default');

let runs = 0;
plugin.sync = async () => void runs++;
const tick = () => [...intervals.values()][0].fn();
tick();
assert.equal(runs, 1, 'a tick syncs');
plugin.syncing = true;
tick();
assert.equal(runs, 1, 'a tick during a run is skipped');
plugin.syncing = false;

plugin.settings.syncEveryMinutes = 2;
plugin.restartTimer();
assert.equal(intervals.size, 1, 'restart replaces the timer');
assert.equal([...intervals.values()][0].ms, 120_000);
plugin.settings.syncEveryMinutes = 0;
plugin.restartTimer();
assert.equal(intervals.size, 0, '0 stops it');

plugin.settings.syncEveryMinutes = 5;
plugin.settings.pods = [];
plugin.restartTimer();
tick();
assert.equal(runs, 1, 'nothing configured, nothing syncs');

console.log('timed sync: all checks passed');
