/**
 * A sync beside a live typing server: a note somebody is typing in is left alone on
 * both sides until everybody left. The server here is a stand-in that asks the pod
 * with the ticket, as the real one does. Creates and deletes `hd-scratch/`.
 *
 *   node test/run.mjs held
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Runner } from './headless.bundle.mjs';
import { createFetcher, walk } from './sync.bundle.mjs';

const { POD_URL: POD, POD_ID: id, POD_SECRET: secret } = process.env;
assert(POD && id && secret, 'POD_URL, POD_ID and POD_SECRET required');
const ROOT = new URL('hd-scratch/', POD).href;
const ok = (n) => console.log(`  ok  ${n}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const their = await createFetcher(new URL(POD).origin, id, secret);
const put = async (rel, text) => {
	const res = await their(ROOT + encodeURIComponent(rel), { method: 'PUT', headers: { 'content-type': 'text/markdown' }, body: text });
	assert(res.ok, `PUT ${rel}: ${res.status}`);
};
const body = async (rel) => (await their(ROOT + encodeURIComponent(rel))).text();

const open = new Set();
let mode = 'answers';
const asked = [];
const live = http.createServer(async (req, res) => {
	if (mode === 'broken') return void res.writeHead(502).end('<html>');
	const note = new URL(req.url, 'http://x').searchParams.get('note');
	const { token, dpop } = JSON.parse(req.headers['x-solid-ticket']);
	const pod = await fetch(note, { method: 'HEAD', headers: { authorization: `DPoP ${token}`, dpop } });
	asked.push([note, pod.status]);
	res.writeHead(pod.ok && mode !== 'refuses' ? 200 : 403, { 'content-type': 'application/json' });
	res.end(JSON.stringify({ open: open.has(note) }));
});
await new Promise((r) => live.listen(0, '127.0.0.1', r));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'held-'));
const dir = path.join(root, '.obsidian/plugins/solid-sync');
const data = path.join(dir, 'data.json');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(data, JSON.stringify({
	issuer: new URL(POD).origin,
	pods: [{ url: ROOT, folder: 'Pod' }],
	clientId: id,
	clientSecret: secret,
	syncLog: false,
	liveServer: `http://127.0.0.1:${live.address().port}/`,
}));
const local = (p) => path.join(root, 'Pod', p);
const read = (p) => fs.readFileSync(local(p), 'utf8');
const runner = new Runner(root);
const run = async (scope = false) => {
	const out = await runner.run(scope);
	assert(!out.error, out.error);
	return out;
};
const NAME = 'plan, v1 (draft).md';
const URL_ = ROOT + encodeURIComponent(NAME);
const files = () => fs.readdirSync(path.join(root, 'Pod')).sort();

try {
	await put(NAME, 'v1\n');
	await put('other.md', 'v1\n');
	await run();
	assert.deepEqual(asked, [], 'a first sync asked about notes nobody here can have open');
	ok('notes this vault does not have yet are pulled without asking');

	open.add(URL_);
	await sleep(1100);
	await put(NAME, 'saved by the live server\n');
	await put('other.md', 'v2\n');
	fs.writeFileSync(local(NAME), 'saved by the editor\n');
	await run();
	assert.equal(read(NAME), 'saved by the editor\n');
	assert.equal(await body(NAME), 'saved by the live server\n');
	assert.equal(read('other.md'), 'v2\n');
	assert.deepEqual(files(), ['other.md', NAME]);
	assert.equal(asked.find(([n]) => n === URL_)?.[1], 200, 'the pod did not take the ticket');
	assert.equal(runner.held.size, 1);
	ok('a note open live is left alone on both sides, the others sync');

	await run([]);
	assert.equal(await body(NAME), 'saved by the live server\n');
	ok('an edit here does not push it either');

	open.clear();
	fs.writeFileSync(local(NAME), 'the last word\n');
	await put(NAME, 'the last word\n');
	await run([...runner.held]);
	assert.deepEqual(files(), ['other.md', NAME], 'the same text on both sides became a conflict');
	assert.equal(runner.held.size, 0);
	ok('once everybody left, the same text on both sides is simply recorded');

	mode = 'refuses';
	fs.writeFileSync(local(NAME), 'edited alone\n');
	await run([]);
	assert.equal(await body(NAME), 'edited alone\n');
	ok('a note the live server will not take syncs as before');

	mode = 'broken';
	fs.writeFileSync(local(NAME), 'while it is down\n');
	const { result } = await run([]);
	assert.match(result, /1 skipped/);
	assert.match(runner.lastSkipped[0], /live typing server does not answer/);
	assert.equal(await body(NAME), 'edited alone\n');
	ok('a live server that does not answer holds the change, and the report says so');

	const saved = JSON.parse(fs.readFileSync(data, 'utf8'));
	const entry = saved.state[`Pod/${NAME}`];
	assert(entry.held, 'the wait is not recorded, so a restart would begin it again');
	entry.held = new Date(Date.now() - 11 * 60_000).toISOString();
	fs.writeFileSync(data, JSON.stringify(saved));
	await run([]);
	assert.equal(await body(NAME), 'while it is down\n');
	assert.equal(runner.state[`Pod/${NAME}`].held, undefined);
	ok('and lets it go after ten minutes');

	mode = 'answers';
	open.add(URL_);
	await sleep(1100);
	await put(NAME, 'typed by the others\n');
	await run([URL_]);
	await run([ROOT + 'other.md']);
	assert.deepEqual([...runner.held], [URL_], 'a run about another note forgot the one that waits');
	open.clear();
	await run([ROOT + 'other.md']);
	assert.equal(read(NAME), 'typed by the others\n');
	ok('a note only the others typed in arrives once they left, whatever else synced meanwhile');
} finally {
	live.close();
	for (const r of (await walk(their, ROOT)).resources) await their(r.url, { method: 'DELETE' });
	await their(ROOT, { method: 'DELETE' });
	fs.rmSync(root, { recursive: true, force: true });
}
console.log('held: all passed');
process.exit(0);
