import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { join_, sleep, startLive, until, world } from './helpers.js';

const w = await world();
const { alice, bob, carol, team } = w.people;
const notes = await w.folder('basic');
const make = async (name, body) => {
	await w.put(notes + name, body);
	return notes + name;
};

test('two people typing at once converge and reach the pod', async (t) => {
	const live = await startLive(t, w, 4110);
	const note = await make('two.md', '# Plan\n\nFirst line.\n\nSecond line.\n');
	const a = join_(t, live, alice, note);
	const b = join_(t, live, team, note);
	await Promise.all([a.synced(), b.synced()]);
	assert.equal(a.string(), '# Plan\n\nFirst line.\n\nSecond line.\n');
	for (let i = 0; i < 40; i++) {
		a.text.insert(a.string().indexOf('First line.') + 11, 'a');
		b.text.insert(b.text.length, 'b');
		if (i % 5 === 0) await sleep(5);
	}
	await until(() => a.string() === b.string() && a.string().includes('a'.repeat(40)) && a.string().endsWith('b'.repeat(40)));
	await until(async () => (await w.get(note)) === a.string(), 20_000, 'the pod');
	const lat = [];
	for (let i = 0; i < 20; i++) {
		const length = b.text.length;
		const at = performance.now();
		a.text.insert(0, 'z');
		while (b.text.length === length) await new Promise(setImmediate);
		lat.push(performance.now() - at);
	}
	t.diagnostic(`keystroke to the other person, same machine: median ${lat.sort((x, y) => x - y)[10].toFixed(1)} ms`);
});

test('a read-only member watches and cannot write; a stranger is refused', async (t) => {
	const live = await startLive(t, w, 4111);
	const note = await make('ro.md', 'Only this.\n');
	const a = join_(t, live, alice, note);
	const b = join_(t, live, bob, note);
	const c = join_(t, live, carol, note);
	await Promise.all([a.synced(), b.synced(), until(() => c.refused)]);
	assert.equal(b.scope, 'readonly');
	assert.equal(c.refused, 'permission-denied');
	assert.equal(c.string(), '');
	b.text.insert(0, 'BOB ');
	a.text.insert(a.text.length, 'from alice');
	await until(() => b.string().includes('from alice'));
	await sleep(400);
	assert.ok(!a.string().includes('BOB'));
	assert.ok(!(await w.get(note)).includes('BOB'));
});

test('a ticket works once', async (t) => {
	const live = await startLive(t, w, 4112);
	const note = await make('replay.md', 'x\n');
	const ticket = await alice.ticket(note);
	await join_(t, live, alice, note, { token: () => ticket }).synced();
	const again = join_(t, live, alice, note, { token: () => ticket });
	await until(() => again.refused);
	assert.equal(again.string(), '');
	for (const line of live.log.split('\n')) assert.ok(!line.includes(JSON.parse(ticket).token), 'a token was logged');
});

test('no request leaves for an address outside the allowed pods, and redirects are not followed', async (t) => {
	const seen = [];
	const canary = http.createServer((req, res) => {
		seen.push(req.url);
		if (req.url.startsWith('/allowed/')) res.writeHead(302, { location: '/elsewhere.md' });
		res.end();
	});
	await new Promise((r) => canary.listen(4119, '127.0.0.1', r));
	t.after(() => canary.close());
	const base = 'http://127.0.0.1:4119/';
	const live = await startLive(t, w, 4113, { ALLOWED_PODS: `${base}allowed/ ${w.pod}team/basic/` });
	const bad = [
		`${base}other/a.md`,
		`http://user:pw@127.0.0.1:4119/allowed/a.md`,
		`${base}allowed/`,
		`${base}allowed/.acl`,
		`${base}allowed/a.md.meta`,
		`${base}allowed/a.png`,
		`${base}allowed/a.md?x=1`,
		`${base}allowed/%2e%2e/a.md`,
		`${base}allowed/x/../../a.md`,
		`${base}allowed%2Fa.md`,
		`${w.pod}team/other/a.md`,
		'not a url',
	];
	const status = async (note) => (await fetch(`${live.http}/status?note=${encodeURIComponent(note)}`, { headers: { 'x-solid-ticket': '{"token":"t","dpop":"d"}' } })).status;
	for (const note of bad) assert.equal(await status(note), 403, note);
	const client = join_(t, live, alice, bad[0], { token: () => '{"token":"t","dpop":"d"}' });
	await until(() => client.refused);
	assert.deepEqual(seen, []);
	assert.equal(await status(`${base}allowed/a.md`), 403);
	assert.deepEqual(seen, ['/allowed/a.md']);
	assert.equal((await fetch(`${live.http}/healthz`)).status, 200);
});

test('opening without typing changes nothing; CRLF, byte order mark and a missing final newline survive', async (t) => {
	const live = await startLive(t, w, 4114);
	const body = '\uFEFF# Title\r\n\r\nno newline at the end';
	const note = await make('crlf.md', body);
	const before = await w.etag(note);
	const a = join_(t, live, alice, note);
	await a.synced();
	assert.equal(a.string(), '# Title\n\nno newline at the end');
	await sleep(1500);
	a.leave();
	await sleep(400);
	assert.equal(await w.etag(note), before);
	const b = join_(t, live, alice, note);
	await b.synced();
	b.text.insert(b.text.length, ', more');
	await until(async () => (await w.get(note)) === `${body}, more`, 20_000, 'the pod');
});

test('a 500 KB note joins and saves; one over the limit is refused', async (t) => {
	const live = await startLive(t, w, 4115);
	const body = `${'A line of a long note, sixty-four bytes long with its newline..\n'.repeat(8000)}`;
	const note = await make('big.md', body);
	let at = performance.now();
	const a = join_(t, live, alice, note);
	await a.synced();
	t.diagnostic(`join a ${Math.round(body.length / 1024)} KB note: ${(performance.now() - at).toFixed(0)} ms`);
	assert.equal(a.string().length, body.length);
	at = performance.now();
	a.text.insert(0, 'top ');
	await until(async () => (await w.get(note)) === `top ${body}`, 10_000, 'the pod');
	t.diagnostic(`one edit of it on the pod: ${(performance.now() - at).toFixed(0)} ms, debounce 150 ms included`);
	const huge = await make('huge.md', 'x'.repeat(1024 * 1024 + 1));
	const b = join_(t, live, alice, huge);
	await until(() => b.refused);
	assert.equal(b.refused, 'too large');
});
