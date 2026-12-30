// Its own pod server behind a cable that can be pulled, so the others keep theirs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startCss } from './css.js';
import { join_, proxy, sleep, startLive, until, world } from './helpers.js';

test('pod away: people are told, typing goes on, and it is saved when the pod is back', async (t) => {
	const cable = await proxy(t, 4150, 4151);
	const css = await startCss(4151, 'http://localhost:4150/');
	t.after(css.stop);
	const w = await world(css.base, await css.ready());
	const notes = await w.folder('down');
	const note = `${notes}n.md`;
	await w.put(note, 'base\n');
	const live = await startLive(t, w, 4152);
	const a = join_(t, live, w.people.alice, note);
	await a.synced();
	cable.cut();
	a.text.insert(0, 'typed during the outage, ');
	await until(() => a.messages.some((m) => m.type === 'save' && !m.ok), 8000, 'the warning');
	a.leave();
	await sleep(500);
	cable.restore();
	await until(async () => (await w.get(note)) === 'typed during the outage, base\n', 15_000, 'the save');
	assert.equal((await fetch(`${live.http}/healthz`)).status, 200);
});
