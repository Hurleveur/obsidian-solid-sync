import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join_, proxy, sleep, startLive, until, world } from './helpers.js';

const w = await world();
const { alice, team } = w.people;
const notes = await w.folder('restart');
const make = async (name, body) => {
	await w.put(notes + name, body);
	return notes + name;
};
const count = (text, word) => text.split(word).length - 1;

test('killed mid-session and restarted: nothing lost, nothing doubled', async (t) => {
	const live = await startLive(t, w, 4130, { SAVE_DEBOUNCE_MS: '5000', SAVE_MAX_WAIT_MS: '5000' });
	const note = await make('kill.md', 'Start.\n\nOutside here.\n');
	const a = join_(t, live, alice, note);
	const b = join_(t, live, team, note);
	await Promise.all([a.synced(), b.synced()]);
	a.text.insert(0, 'before-kill ');
	await until(() => b.string().includes('before-kill'));
	assert.ok(!(await w.get(note)).includes('before-kill'), 'the save must still be owed at the kill');
	await live.kill('SIGKILL');
	a.text.insert(0, 'while-down ');
	await w.put(note, 'Start.\n\nOutside here, changed while down.\n');
	await live.start();
	await until(async () => {
		const pod = await w.get(note);
		return pod === a.string() && pod === b.string() && pod.includes('while-down') && pod.includes('changed while down');
	}, 15_000, 'everything on the pod');
	for (const word of ['Start.', 'before-kill', 'while-down', 'changed while down', 'Outside here']) assert.equal(count(a.string(), word), 1, `${word}: ${a.string()}`);
});

test('killed with everybody gone: the owed text is saved at the next start', async (t) => {
	const live = await startLive(t, w, 4131, { SAVE_DEBOUNCE_MS: '30000', SAVE_MAX_WAIT_MS: '30000' });
	const note = await make('owed.md', 'base\n');
	const cable = await proxy(t, 4132, 4131);
	const a = join_(t, live, alice, note, { url: 'ws://127.0.0.1:4132' });
	await a.synced();
	a.text.insert(0, 'owed ');
	await until(() => a.provider.unsyncedChanges === 0);
	cable.cut();
	a.leave();
	await live.kill('SIGKILL');
	assert.equal(await w.get(note), 'base\n');
	await live.start();
	await until(async () => (await w.get(note)) === 'owed base\n', 10_000, 'the recovered save');
});

test('SIGTERM saves everything and exits', async (t) => {
	const live = await startLive(t, w, 4133, { SAVE_DEBOUNCE_MS: '30000', SAVE_MAX_WAIT_MS: '30000' });
	const note = await make('term.md', 'base\n');
	const a = join_(t, live, alice, note);
	await a.synced();
	a.text.insert(0, 'term ');
	await until(() => a.provider.unsyncedChanges === 0);
	await sleep(50);
	assert.equal(await live.kill('SIGTERM'), 0, live.log);
	assert.equal(await w.get(note), 'term base\n');
});
