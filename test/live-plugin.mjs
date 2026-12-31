// The plugin as people install it, in two real Obsidian windows (hidden in a virtual
// display), with the headless runner on one of the vaults: open a note, type together,
// and what goes wrong around it.
//   npm run build && env -u WAYLAND_DISPLAY xvfb-run -a node test/live-plugin.mjs
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCss } from '../live-server/test/css.js';
import { proxy, sleep, startLive, until, world } from '../live-server/test/helpers.js';
import { openWindow } from './live-windows.mjs';

if (process.env.WAYLAND_DISPLAY || !process.env.DISPLAY) throw new Error('run under xvfb-run with WAYLAND_DISPLAY unset: no window may reach the desktop');

const root = fs.mkdtempSync(path.join(tmpdir(), 'live-plugin-'));
const CLI = fileURLToPath(new URL('../headless.cjs', import.meta.url));
const cleanup = [];
const t = { after: (f) => cleanup.push(f) };
let failed = 0;
const ok = (name, value, extra = '') => {
	if (!value) failed++;
	console.log(value ? 'PASS' : 'FAIL', name, value ? '' : extra);
};
const holds = (check, ms = 10_000) => until(check, ms).then(() => true, () => false);
const count = (s, part) => s.split(part).length - 1;

// A comma: spelled one way by the pod and another by a vault path.
const NAME = 'plan, v1.md';
const SEED = '# Plan\n\nFirst line.\n\nSecond line.\n';

try {
	const css = await startCss(4170);
	cleanup.push(css.stop);
	const w = await world(css.base, await css.ready());
	const folder = await w.folder('plugin');
	const note = folder + encodeURIComponent(NAME);
	await w.put(note, SEED);
	await w.put(`${folder}other.md`, 'Another note.\n');
	await w.put(`${folder}early.md`, 'Early.\n');
	const live = await startLive(t, w, 4171, { VANISHED_MS: '3000' });
	const cable = await proxy(t, 4172, 4171);
	const data = (who, port) => ({
		issuer: css.base,
		clientId: w.creds[who].id,
		clientSecret: w.creds[who].secret,
		webId: `${css.base}${who}/profile/card#me`,
		pods: [{ url: folder, folder: 'Team' }],
		syncOnStartup: true,
		syncOnChange: true,
		syncLog: false,
		liveServer: `http://127.0.0.1:${port}`,
	});
	const start = (name, who, port, debug) =>
		openWindow({ root, cleanup, name, port: debug, files: {}, plugin: { id: 'solid-sync', main: fileURLToPath(new URL('../main.js', import.meta.url)), data: data(who, port) } });
	const [a, b] = await Promise.all([start('a', 'alice', 4171, 4173), start('b', 'team', 4172, 4174)]);
	// The always-on sync, on A's vault only.
	const runner = spawn(process.execPath, [CLI, a.vault], { stdio: ['ignore', 'pipe', 'pipe'] });
	cleanup.push(() => runner.kill());
	let log = '';
	for (const s of [runner.stdout, runner.stderr]) s.on('data', (d) => (log += d));

	const file = (x, name = NAME) => x.file(`Team/${name}`);
	const open = (x, name = NAME) => x.ev(`(async () => { const l = app.workspace.getLeavesOfType('markdown')[0] ?? app.workspace.getLeaf(false); await l.openFile(app.vault.getFileByPath(${JSON.stringify(`Team/${name}`)}), { state: { mode: 'source', source: false } }); app.workspace.setActiveLeaf(l, { focus: true }) })()`);
	const bar = (x) => x.ev("app.plugins.plugins['solid-sync'].live.bar.textContent");
	const conflicts = (x) => fs.readdirSync(`${x.vault}/Team`).filter((f) => f.includes('conflict'));
	const same = async (...parts) => {
		const [x, y] = [await a.doc(), await b.doc()];
		return x === y && parts.every((p) => count(x, p) === 1);
	};
	const show = async () => JSON.stringify([await a.doc(), await b.doc(), await bar(a), await bar(b), log.slice(-600)]);

	ok('both vaults sync at start', await holds(() => file(a) === SEED && file(b) === SEED && file(a, 'early.md') && file(b, 'early.md'), 20_000), log);
	await Promise.all([open(a), open(b)]);
	ok('opening a note is enough: both go live', await holds(async () => (await bar(a)) === 'Live' && (await bar(b)) === 'Live'), await show());
	ok('a cursor carries the name from the login', await holds(() => a.ev("app.plugins.plugins['solid-sync'].live.sessions.options.name === 'alice'")));

	await a.cursor('First line.');
	await b.cursor('Second line.');
	await Promise.all([a.type(' Ana types this.'), b.type(' Ben types that.')]);
	const both = '# Plan\n\nFirst line. Ana types this.\n\nSecond line. Ben types that.\n';
	ok('typing at once reaches both windows, both files and the pod', await holds(async () => (await a.doc()) === both && (await b.doc()) === both && file(a) === both && file(b) === both && (await w.get(note)) === both, 15_000), await show());
	// SHOTS=<folder> keeps a picture of each window.
	if (process.env.SHOTS) await Promise.all([a.shot(`${process.env.SHOTS}/a.png`), b.shot(`${process.env.SHOTS}/b.png`)]);

	await w.put(note, both.replace('# Plan', '# Plan, renamed by an app'));
	ok('an edit by another app on the pod joins in', await holds(() => same('renamed by an app', 'Ana types this.', 'Ben types that.')), await show());

	const saw = [];
	await live.kill();
	await a.cursor('Ana types this.');
	await a.type(' While it is down.');
	await sleep(500);
	saw.push(await bar(a));
	await live.start();
	ok('the live server killed and started again: nothing lost or doubled', await holds(() => same('While it is down.', 'Ana types this.', 'Ben types that.'), 25_000), await show());
	ok('...and the status bar said so meanwhile', saw[0] === 'Live: offline', saw[0]);

	cable.cut();
	await b.cursor('Ben types that.');
	await b.type(' On a train.');
	await a.cursor('While it is down.');
	await a.type(' Still here.');
	await sleep(3000);
	cable.restore();
	ok('a lost connection: both sides meet again', await holds(() => same('On a train.', 'Still here.', 'While it is down.'), 25_000), await show());
	ok('no conflict copy so far, with the runner at work beside it', !conflicts(a).length && !conflicts(b).length, JSON.stringify([conflicts(a), conflicts(b)]));

	// --- typed before the session was there ------------------------------------
	await open(a, 'early.md');
	await a.cursor('Early.');
	await a.type(' Bird.');
	ok('words typed while a note is still connecting stay in it, once', await holds(async () => (await bar(a)) === 'Live' && count(await w.get(`${folder}early.md`), 'Bird.') === 1), await show());
	ok('...without a conflict copy', !conflicts(a).length && (await a.doc()) === 'Early. Bird.\n', JSON.stringify([conflicts(a), await a.doc()]));

	// --- A left first, B goes on, then leaves ------------------------------------
	await b.cursor('On a train.');
	await b.type(' After Ana left.');
	await sleep(1500);
	const held = file(a);
	await open(b, 'other.md');
	const last = await until(async () => { const s = await w.get(note); return s.includes('After Ana left.') && s; }, 10_000, 'the last save');
	ok("while B types, A's closed copy waits", !held.includes('After Ana left.'));
	ok("once B left too, A's file gets the last text by itself", await holds(() => file(a) === last, 45_000), JSON.stringify([file(a), last, log.slice(-600)]));
	ok('...and nobody has a conflict copy', !conflicts(a).length && !conflicts(b).length && file(b) === last, JSON.stringify([conflicts(a), conflicts(b)]));

	// --- B's Obsidian dies while A goes on --------------------------------------
	await live.kill();
	await Promise.all([open(a), open(b)]);
	await sleep(1000);
	await live.start();
	ok('opened while the live server was away for a moment: live within seconds', await holds(async () => (await bar(a)) === 'Live' && (await bar(b)) === 'Live'), await show());
	await b.cursor('After Ana left.');
	await b.type(' Last words of Ben.');
	await sleep(8500);
	b.quit();
	await a.cursor('Last words of Ben.');
	await a.type(' Ana goes on.');
	await sleep(3500);
	await open(a, 'other.md');
	await until(async () => (await w.get(note)).includes('Ana goes on.'), 10_000, 'the save');
	let once = '';
	const took = await holds(async () => {
		once = await new Promise((r) => execFile(process.execPath, [CLI, b.vault, '--once'], (_e, out, err) => r(out + err)));
		return file(b).includes('Ana goes on.');
	}, 20_000);
	if (!took) console.log('B:', once, file(b), await live.status?.(note));
	ok("Obsidian killed on B while A types on: B's next sync just takes the text", !conflicts(b).length && file(b) === (await w.get(note)) && count(file(b), 'Last words of Ben.') === 1, JSON.stringify([conflicts(b), file(b)]));
} catch (error) {
	failed++;
	console.log('ERROR', error.stack);
} finally {
	for (const f of cleanup.reverse()) await f();
	await sleep(500);
	fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	console.log(failed ? `${failed} failed` : 'live-plugin: all passed');
	process.exit(failed ? 1 : 0);
}
