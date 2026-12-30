import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join_, proxy, sleep, startLive, until, world } from './helpers.js';

const w = await world();
const { alice, carol, team } = w.people;
const notes = await w.folder('status');

const open = async (live, note, who = alice) => {
	const res = await fetch(`${live.http}/status?note=${encodeURIComponent(note)}`, { headers: { 'x-solid-ticket': await who.ticket(note) } });
	return res.status === 200 ? (await res.json()).open : res.status;
};

test('open while joined, closed after leaving, held open after vanishing', async (t) => {
	const live = await startLive(t, w, 4140, { VANISHED_MS: '5000' });
	const note = `${notes}s.md`;
	await w.put(note, 'x\n');
	assert.equal(await open(live, note), false);
	assert.equal(await open(live, note, carol), 403);
	const a = join_(t, live, alice, note);
	await a.synced();
	assert.equal(await open(live, note), true);
	a.leave();
	await until(async () => (await open(live, note)) === false, 15_000, 'closed');

	const cable = await proxy(t, 4141, 4140);
	const b = join_(t, live, alice, note, { url: 'ws://127.0.0.1:4141', client: 'laptop' });
	await b.synced();
	cable.cut();
	b.leave();
	await sleep(300);
	assert.equal(await open(live, note), true);
	await until(async () => (await open(live, note)) === false, 15_000, 'the hold to end');
});

test('the hold outlives a restart, and the same client leaving properly ends it', async (t) => {
	const live = await startLive(t, w, 4142);
	const note = `${notes}r.md`;
	await w.put(note, 'x\n');
	const a = join_(t, live, alice, note, { client: 'laptop' });
	await a.synced();
	await live.kill('SIGKILL');
	a.leave();
	await live.start();
	assert.equal(await open(live, note), true);
	const again = join_(t, live, alice, note, { client: 'laptop' });
	await again.synced();
	again.leave();
	await until(async () => (await open(live, note)) === false, 15_000, 'closed');
});

test('offline for a while and back: both sides have each other once', async (t) => {
	const live = await startLive(t, w, 4143);
	const note = `${notes}off.md`;
	await w.put(note, 'base\n');
	const cable = await proxy(t, 4144, 4143);
	const a = join_(t, live, alice, note, { url: 'ws://127.0.0.1:4144' });
	const b = join_(t, live, team, note);
	await Promise.all([a.synced(), b.synced()]);
	cable.cut();
	await until(() => a.socket.status === 'disconnected');
	a.text.insert(0, 'offline ');
	b.text.insert(b.text.length, 'online');
	await sleep(600);
	assert.ok(!b.string().includes('offline'));
	cable.restore();
	await until(async () => a.string() === b.string() && (await w.get(note)) === 'offline base\nonline', 10_000, 'the merge');
});
