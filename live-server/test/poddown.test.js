// Its own pod server behind a cable that can be pulled, so the others keep theirs.
import assert from 'node:assert/strict';
import { after as after_, before, test } from 'node:test';
import { startCss } from './css.js';
import { join_, proxy, sleep, startLive, until, world } from './helpers.js';

let shared;
let cable;
const after = [];
before(async () => {
	cable = await proxy({ after: (f) => after.push(f) }, 4150, 4151);
	const css = await startCss(4151, 'http://localhost:4150/');
	after.push(css.stop);
	shared = await world(css.base, await css.ready());
});
after_(() => after.forEach((f) => f()));

test('a note stays open after the last person left until the pod holds it', async (t) => {
	const w = shared;
	const notes = await w.folder('slow');
	const note = `${notes}n.md`;
	await w.put(note, 'base\n');
	const live = await startLive(t, w, 4153);
	const open = async () => (await (await fetch(`${live.http}/status?note=${encodeURIComponent(note)}`, { headers: { 'x-solid-ticket': await w.people.alice.ticket(note) } })).json()).open;
	const a = join_(t, live, w.people.alice, note);
	await a.synced();
	cable.holdWrites();
	a.text.insert(0, 'last words, ');
	await until(() => a.provider.unsyncedChanges === 0);
	a.leave();
	await sleep(700);
	assert.equal(await w.get(note), 'base\n', 'the save must still be on its way');
	assert.equal(await open(), true);
	cable.releaseWrites();
	await until(async () => (await open()) === false, 20_000, 'closed once saved');
	assert.equal(await w.get(note), 'last words, base\n');
});

test('pod away: people are told, typing goes on, and it is saved when the pod is back', async (t) => {
	const w = shared;
	const notes = await w.folder('down');
	const note = `${notes}n.md`;
	await w.put(note, 'base\n');
	const live = await startLive(t, w, 4152);
	const a = join_(t, live, w.people.alice, note);
	await a.synced();
	cable.cut();
	a.text.insert(0, 'typed during the outage, ');
	await until(() => a.messages.some((m) => m.type === 'save' && !m.ok), 20_000, 'the warning');
	a.leave();
	await sleep(500);
	cable.restore();
	await until(async () => (await w.get(note)) === 'typed during the outage, base\n', 15_000, 'the save');
	assert.equal((await fetch(`${live.http}/healthz`)).status, 200);
});
