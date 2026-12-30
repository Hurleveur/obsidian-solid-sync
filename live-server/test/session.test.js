import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join_, sleep, startLive, until, world } from './helpers.js';
import { watchNote } from '../pod.js';

const w = await world();
const { alice, bob, team } = w.people;
const notes = await w.folder('session');
const make = async (name, body) => {
	await w.put(notes + name, body);
	return notes + name;
};
const count = (text, word) => text.split(word).length - 1;

test('outside edits on the pod are merged while people type', async (t) => {
	const live = await startLive(t, w, 4120);
	const note = await make('outside.md', 'Alpha.\n\nMiddle.\n\nOmega.\n');
	const a = join_(t, live, alice, note);
	const b = join_(t, live, team, note);
	await Promise.all([a.synced(), b.synced()]);
	const at = performance.now();
	await w.put(note, 'Alpha.\n\nMiddle, by the assistant.\n\nOmega.\n');
	await until(() => a.string().includes('by the assistant'));
	t.diagnostic(`outside edit in the session after ${(performance.now() - at).toFixed(0)} ms`);
	for (let i = 0; i < 6; i++) {
		a.text.insert(0, `[a${i}]`);
		// Written the way a careful outside writer does it: only over what it read, so
		// body and ETag come from one response.
		await until(async () => {
			const read = await team.fetch(note, { headers: { 'cache-control': 'no-cache' } });
			return (await team.fetch(note, { method: 'PUT', headers: { 'content-type': 'text/markdown', 'if-match': read.headers.get('etag') }, body: `${await read.text()}out${i}\n` })).ok;
		});
		b.text.insert(b.string().indexOf('Omega'), `[b${i}]`);
		await sleep(120);
	}
	const words = [0, 1, 2, 3, 4, 5].flatMap((i) => [`[a${i}]`, `out${i}\n`]);
	await until(async () => {
		const pod = await w.get(note);
		return pod === a.string() && pod === b.string() && words.every((x) => count(pod, x) === 1);
	}, 10_000, 'every edit exactly once');
	assert.equal(count(a.string(), 'by the assistant'), 1);
	assert.deepEqual(a.messages.filter((m) => m.type === 'clash'), []);
});

test('the same word changed by a person and from outside keeps the replaced text and says so', async (t) => {
	const live = await startLive(t, w, 4121, { SAVE_DEBOUNCE_MS: '3000', SAVE_MAX_WAIT_MS: '3000' });
	const note = await make('clash.md', 'The meeting is on Monday.\n');
	const a = join_(t, live, alice, note);
	await a.synced();
	const at = a.string().indexOf('Monday');
	a.doc.transact(() => (a.text.delete(at, 6), a.text.insert(at, 'Tuesday')));
	await sleep(100);
	await w.put(note, 'The meeting is on Friday.\n');
	const lost = await until(() => a.messages.find((m) => m.type === 'clash'), 20_000, 'the clash message');
	assert.equal(lost.text, 'The meeting is on Tuesday.\n');
});

test('a note deleted on the pod is not brought back', async (t) => {
	const live = await startLive(t, w, 4122);
	const note = await make('gone.md', 'here\n');
	const a = join_(t, live, alice, note);
	await a.synced();
	await w.delete(note);
	await until(() => a.messages.some((m) => m.type === 'deleted'));
	a.text.insert(0, 'still typing ');
	await sleep(700);
	assert.equal((await team.fetch(note, { method: 'HEAD' })).status, 404);
	a.leave();
	await sleep(300);
	assert.equal((await team.fetch(note, { method: 'HEAD' })).status, 404);
});

test('access is asked again during the session: downgraded, then removed', async (t) => {
	const folder = await w.folder('recheck', { alice: 'rw', bob: 'rw', live: 'rw' });
	const note = `${folder}n.md`;
	await w.put(note, 'shared\n');
	const live = await startLive(t, w, 4123, { RECHECK_MS: '300' });
	const a = join_(t, live, alice, note);
	const b = join_(t, live, bob, note);
	await Promise.all([a.synced(), b.synced()]);
	await w.folder('recheck', { alice: 'rw', bob: 'r', live: 'rw' });
	await until(() => b.messages.some((m) => m.type === 'access' && !m.write));
	b.text.insert(0, 'SNEAK ');
	await sleep(300);
	assert.ok(!a.string().includes('SNEAK'));
	await w.folder('recheck', { alice: 'rw', live: 'rw' });
	await until(() => b.messages.some((m) => m.type === 'refused'));
	a.text.insert(0, 'after ');
	await sleep(400);
	assert.ok(!b.string().includes('after'));
	assert.ok(a.string().startsWith('after '));
});

test('a client that stops answering the access question is dropped', async (t) => {
	const live = await startLive(t, w, 4124, { RECHECK_MS: '300', RECHECK_ANSWER_MS: '500' });
	const note = await make('silent.md', 'x\n');
	let asked = 0;
	const quiet = join_(t, live, alice, note, { token: () => (asked++ ? new Promise(() => {}) : alice.ticket(note)) });
	await quiet.synced();
	const b = join_(t, live, team, note);
	await b.synced();
	await until(() => !quiet.provider.isAuthenticated, 5000, 'the drop');
	b.text.insert(0, 'unheard ');
	await sleep(300);
	assert.ok(!quiet.string().includes('unheard'));
});

test('a viewer never changes the pod', async (t) => {
	const live = await startLive(t, w, 4125);
	const note = await make('view.md', 'v\n');
	const before = await w.etag(note);
	const v = join_(t, live, bob, note);
	await v.synced();
	v.text.insert(0, 'nope');
	await sleep(600);
	assert.equal(await w.etag(note), before);
});

test('a note that cannot be subscribed to is still looked at', async () => {
	let looked = 0;
	const stop = watchNote({ fetch: async () => new Response(null, { status: 404 }) }, `${w.pod}team/none.md`, () => looked++, 10);
	await until(() => looked >= 2);
	stop();
});
