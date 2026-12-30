/**
 * The headless runner on a real folder against a real pod: what an always-on computer
 * does all day, and what goes wrong around it. Creates and deletes `rn-scratch/`.
 *
 *   node test/run.mjs runner
 *
 * `quick` holds the promise the runner makes: an edit crosses in seconds, by being
 * told of it. The timed full check is set to an hour here, so nothing passes by it.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from './obsidian-stub.mjs';
import { keepInSync } from './headless.bundle.mjs';
import { createFetcher, listContainer, SolidSyncPlugin, walk } from './sync.bundle.mjs';

const { POD_URL: POD, POD_ID: id, POD_SECRET: secret } = process.env;
assert(POD && id && secret, 'POD_URL, POD_ID and POD_SECRET required');
const ROOT = new URL('rn-scratch/', POD).href;
const CLI = new URL('../headless.cjs', import.meta.url).pathname;
const quick = 8_000;

const ok = (n) => console.log(`  ok  ${n}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, cond, ms = quick) => {
	const start = Date.now();
	while (!(await cond())) {
		if (Date.now() - start > ms) throw new Error(`not within ${ms / 1000} s: ${what}`);
		await sleep(50);
	}
	return ((Date.now() - start) / 1000).toFixed(1);
};

// The runner's requests, and what can happen to them. The teammate goes around it.
const realFetch = globalThis.fetch;
const teammate = { on: false };
let offline = false;
let sent = [];
let beforePut = null;
globalThis.fetch = async (url, init = {}) => {
	if (teammate.on) return realFetch(url, init);
	if (offline) throw new TypeError('fetch failed');
	const method = (init.method ?? 'GET').toUpperCase();
	sent.push(`${method} ${String(url).replace(ROOT, '')}`);
	if (method === 'PUT' && beforePut) {
		const act = beforePut;
		beforePut = null;
		await act();
	}
	return realFetch(url, init);
};
const sockets = new Set();
const RealSocket = globalThis.WebSocket;
globalThis.WebSocket = class extends RealSocket {
	constructor(url) {
		super(url);
		sockets.add(this);
	}
};

// Everything the teammate sends is made with the switch on, so it is never cut off.
const their = await createFetcher(new URL(POD).origin, id, secret);
const as = async (fn) => {
	teammate.on = true;
	try {
		return await fn();
	} finally {
		teammate.on = false;
	}
};
const enc = (rel) => ROOT + rel.split('/').map(encodeURIComponent).join('/');
const put = (rel, text) =>
	as(async () => {
		const res = await their(enc(rel), { method: 'PUT', headers: { 'content-type': 'text/markdown' }, body: text });
		assert(res.ok, `PUT ${rel}: ${res.status}`);
	});
const body = (rel) =>
	as(async () => {
		const res = await their(enc(rel));
		return res.ok ? res.text() : null;
	});
const remove = (url) => as(() => their(url, { method: 'DELETE' }));

const makeVault = (name) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
	const dir = path.join(root, '.obsidian/plugins/solid-sync');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({
		issuer: new URL(POD).origin,
		pods: [{ url: ROOT, folder: 'Pod' }],
		clientId: id,
		clientSecret: secret,
		pushDeletions: false,
		syncLog: true,
		history: true,
		ignore: '',
	}));
	const local = (p) => path.join(root, 'Pod', p);
	return {
		root,
		dir,
		local,
		data: () => JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8')),
		read: (p) => (fs.existsSync(local(p)) ? fs.readFileSync(local(p), 'utf8') : null),
		write: (p, text) => {
			fs.mkdirSync(path.dirname(local(p)), { recursive: true });
			fs.writeFileSync(local(p), text);
		},
		files: () => (fs.existsSync(local('')) ? fs.readdirSync(local(''), { recursive: true }).filter((f) => fs.statSync(local(f)).isFile()).sort() : []),
	};
};
const conflicts = (v) => v.files().filter((f) => f.includes('pod conflict'));

const lines = [];
const v = makeVault('runner');
const crash = makeVault('runner-crash');
let stop;
try {
	await put('old/ancient.md', 'ancient v1\n');
	await sleep(1100);
	await put('day.md', 'day v1\n');
	await put('meetings/monday.md', 'monday v1\n');
	await put('_sync-log/friend.md', '- 2026-01-01T00:00:00Z pushed old/ancient.md\n');

	// --- a dry run, through the command itself -------------------------------
	v.write('mine.md', 'only here\n');
	const dry = spawnSync(process.execPath, [CLI, v.root, '--dry-run'], { encoding: 'utf8' });
	assert.equal(dry.status, 0, dry.stderr);
	assert.match(dry.stdout, /would write Pod\/day\.md/);
	assert.match(dry.stdout, /would PUT .*mine\.md/);
	assert.match(dry.stdout, /nothing changed: 4 pulled, 1 pushed/);
	assert.deepEqual(v.files(), ['mine.md'], 'a dry run wrote into the folder');
	assert.equal(await body('mine.md'), null, 'a dry run wrote to the pod');
	assert.equal(v.data().state, undefined, 'a dry run recorded something');
	assert.deepEqual(fs.readdirSync(v.dir), ['data.json'], 'a dry run left files behind');
	ok('a dry run names what it would do and changes neither side');

	// --- started ------------------------------------------------------------
	// Room for the log folder, its two logs, and one more: `ancient` is never watched.
	stop = await keepInSync(v.root, { every: 60, watch: 5, log: (l) => lines.push(l) });
	await until('the first full sync', () => v.read('day.md') && v.data().state?.['Pod/mine.md']);
	assert.equal(await body('mine.md'), 'only here\n');
	const status = () => JSON.parse(fs.readFileSync(path.join(v.dir, 'runner.json'), 'utf8'));
	await until('its subscriptions', () => [...sockets].filter((s) => s.readyState === 1).length === 5);
	ok('starting pulls the pod, pushes what is only here, and watches');
	const second = spawnSync(process.execPath, [CLI, v.root], { encoding: 'utf8', timeout: 10_000 });
	assert.equal(second.status, 1);
	assert.match(second.stderr, /another runner/);
	ok('a second runner on the same vault refuses to start');

	// --- a teammate's edits ---------------------------------------------------
	await sleep(1100);
	await put('old/ancient.md', 'ancient v2\n');
	await put('_sync-log/friend.md', '- 2026-01-01T00:00:00Z pushed old/ancient.md\n- 2026-01-02T00:00:00Z pushed old/ancient.md\n');
	let took = await until('an edit named in a sync log', () => v.read('old/ancient.md') === 'ancient v2\n');
	ok(`a teammate's edit to a note nobody watches arrives by their sync log (${took} s)`);

	await put('new folder/plan, v1.md', 'plan\n');
	await put('_sync-log/friend.md', (await body('_sync-log/friend.md')) + '- 2026-01-02T00:00:01Z pushed new folder/plan, v1.md\n');
	took = await until('a new note in a new folder', () => v.read('new folder/plan, v1.md') === 'plan\n');
	ok(`and a new note in a folder this vault has never seen (${took} s)`);

	// --- edits here -----------------------------------------------------------
	v.write('prep/today.md', 'written by an assistant\n');
	took = await until('a local note on the pod', async () => (await body('prep/today.md')) === 'written by an assistant\n');
	ok(`a file written here, in a new folder, reaches the pod (${took} s)`);
	await until('the log line', async () => /pushed prep\/today\.md/.test((await as(async () => {
		const logs = await listContainer(their, `${ROOT}_sync-log/`);
		return (await Promise.all(logs.children.map((c) => their(c.url).then((r) => r.text())))).join('');
	}))));
	await sleep(1500);

	sent = [];
	const later = new Date(Date.now() + 5000);
	fs.utimesSync(v.local('day.md'), later, later);
	await until('the touched file looked at', () => v.data().state['Pod/day.md'].local === later.getTime());
	assert.deepEqual(sent.filter((r) => r.startsWith('PUT')), [], 'an unchanged file was uploaded');
	ok('a file whose time moved but not its text is not uploaded');

	// The note just edited is now among the most recent, so it is watched itself.
	await until('a subscription on it', () => sent.length >= 0 && status().watching === 5);
	await sleep(1100);
	await put('prep/today.md', 'edited by an app that writes no log\n');
	took = await until('an edit to a watched note', () => v.read('prep/today.md')?.startsWith('edited by an app'));
	ok(`an app's edit to a recent note arrives without a log (${took} s)`);

	// --- both at once -----------------------------------------------------------
	beforePut = () => put('mine.md', 'theirs, landed during the upload\n');
	v.write('mine.md', 'ours\n');
	await until('the conflict copy', () => conflicts(v).length === 1);
	const all = [v.read('mine.md'), v.read(conflicts(v)[0]), await body('mine.md')].join('');
	assert.match(all, /ours/);
	assert.match(all, /theirs, landed during the upload/);
	assert.match(await body('mine.md'), /theirs/, 'an edit landing during the upload was erased');
	ok('an edit landing on the pod during our upload is kept beside ours, not erased');
	for (const c of conflicts(v)) fs.unlinkSync(v.local(c));
	await sleep(3000);

	// --- the pod goes away --------------------------------------------------------
	offline = true;
	for (const s of sockets) s.close();
	v.write('day.md', 'written while the pod was away\n');
	await sleep(3500);
	await put('old/ancient.md', 'ancient v3, while we were cut off\n');
	offline = false;
	took = await until('both edits crossing', async () => (await body('day.md')) === 'written while the pod was away\n' && v.read('old/ancient.md').startsWith('ancient v3'), 30_000);
	assert.deepEqual(conflicts(v), []);
	ok(`after the pod was away, what changed on either side crosses by itself (${took} s)`);

	await until('watching again', () => [...sockets].filter((s) => s.readyState === 1).length >= 5, 15_000);
	await sleep(1500);
	for (const s of sockets) s.close();
	await put('_sync-log/friend.md', (await body('_sync-log/friend.md')) + '- 2026-01-03T00:00:00Z pushed meetings/monday.md\n');
	await put('meetings/monday.md', 'monday v2, unseen\n');
	took = await until('an edit made between two connections', () => v.read('meetings/monday.md') === 'monday v2, unseen\n');
	ok(`an edit made while the connections were down is not missed (${took} s)`);

	// --- deleted on the pod -------------------------------------------------------
	await until('watching again', () => [...sockets].filter((s) => s.readyState === 1).length >= 5, 15_000);
	await sleep(1500);
	await remove(`${ROOT}meetings/monday.md`);
	await put('_sync-log/friend.md', (await body('_sync-log/friend.md')) + '- 2026-01-04T00:00:00Z deleted meetings/monday.md\n');
	await until('the deletion', () => v.read('meetings/monday.md') === null);
	assert.equal(fs.readFileSync(path.join(v.root, '.trash/Pod/meetings/monday.md'), 'utf8'), 'monday v2, unseen\n');
	ok('a note deleted on the pod goes to the vault trash');

	// --- Obsidian open on the same vault ---------------------------------------
	globalThis.window = globalThis;
	const plugin = new SolidSyncPlugin({ vault: new Vault(v.root) });
	const file = path.join(v.dir, 'data.json');
	plugin.loadData = async () => JSON.parse(fs.readFileSync(file, 'utf8'));
	plugin.saveData = async (d) => fs.writeFileSync(file, JSON.stringify(d));
	await plugin.loadSettings();
	await sleep(1100);
	v.write('day.md', 'day, edited\n');
	await until('the edit pushed', async () => (await body('day.md')) === 'day, edited\n');
	await until('and recorded', () => v.data().state['Pod/day.md'].hash !== plugin.state['Pod/day.md'].hash);
	// The plugin's copy of the record is now old. Saving a setting must not bring it back.
	plugin.settings.maxFileMB = 7;
	delete plugin.state['Pod/old/ancient.md'];
	const recorded = v.data().state['Pod/day.md'];
	await plugin.saveSettings();
	assert.equal(v.data().maxFileMB, 7);
	assert.deepEqual(v.data().state['Pod/day.md'], recorded, 'saving a setting undid the runner\'s record');
	assert.equal(v.data().state['Pod/old/ancient.md'], undefined, 'the plugin could not drop an entry');
	sent = [];
	await plugin.sync();
	assert.deepEqual(sent, [], 'the plugin synced beside the runner');
	const before = status().full.started;
	await plugin.sync(true);
	assert(status().full.started > before, 'Sync now did not reach the runner');
	assert.match(plugin.lastRun.result ?? '', /pulled/);
	assert.equal(v.data().maxFileMB, 7, 'the runner undid a setting');
	assert(v.data().state['Pod/old/ancient.md'], 'the full check found the dropped note again');
	assert.deepEqual(conflicts(v), []);
	ok('with Obsidian open, the plugin stands down, Sync now asks the runner, and both keep their own changes');

	const check = () =>
		new Promise((resolve) => {
			const child = spawn(process.execPath, [CLI, v.root, '--check']);
			let out = '';
			child.stdout.on('data', (d) => (out += d));
			child.on('close', (code) => resolve({ code, out }));
		});
	const asked = await check();
	assert.equal(asked.code, 0, asked.out);
	assert.match(asked.out, /0 pulled, 0 pushed/);
	await stop();
	stop = null;
	assert.deepEqual(await check(), { code: 1, out: 'failed: no runner is at work on this vault\n' });
	ok('--check has the runner do a full check, and fails when there is none');
	assert(!fs.existsSync(path.join(v.dir, 'runner.json')), 'a stopped runner still says it is at work');
	ok('stopping it hands syncing back to the plugin');

	// --- killed halfway ----------------------------------------------------------
	for (let i = 0; i < 80; i++) await put(`many/n${i}.md`, `note ${i}\n`);
	const child = spawn(process.execPath, [CLI, crash.root]);
	await until('some of the notes', () => crash.files().length > 15, 20_000);
	child.kill('SIGKILL');
	await new Promise((r) => child.on('close', r));
	const had = crash.files().length;
	const total = (await as(() => walk(their, ROOT))).resources.length;
	assert(had < total, 'it had already finished, so nothing was cut short');
	const again = spawnSync(process.execPath, [CLI, crash.root, '--once'], { encoding: 'utf8' });
	assert.equal(again.status, 0, again.stdout + again.stderr);
	assert.deepEqual(conflicts(crash), []);
	assert.equal(crash.files().length, total);
	for (const f of crash.files()) assert.equal(crash.read(f), await body(f), f);
	assert(!fs.readdirSync(crash.dir).some((f) => f.endsWith('.tmp') && f.includes('data.json')));
	ok(`killed after ${had} of ${total} notes, the next start finishes with nothing doubled`);
} catch (e) {
	console.log(lines.join('\n'));
	throw e;
} finally {
	offline = false;
	await stop?.();
	const { resources } = await as(() => walk(their, ROOT));
	for (const r of resources) await remove(r.url);
	for (const c of ['many/', 'old/', 'meetings/', 'new%20folder/', 'prep/', '_sync-log/', '']) await remove(ROOT + c);
	for (const x of [v, crash]) fs.rmSync(x.root, { recursive: true, force: true });
}
console.log('runner: all passed');
process.exit(0);
