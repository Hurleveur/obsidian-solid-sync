// Two real Obsidian windows, hidden in a virtual display, co-typing through a real live
// server and a real local pod. Run: env -u WAYLAND_DISPLAY xvfb-run -a node test/live-obsidian.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { startCss } from '../live-server/test/css.js';
import { proxy, sleep, startLive, until, world } from '../live-server/test/helpers.js';

if (process.env.WAYLAND_DISPLAY || !process.env.DISPLAY) throw new Error('run under xvfb-run with WAYLAND_DISPLAY unset: no window may reach the desktop');

const root = fs.mkdtempSync(path.join(tmpdir(), 'live-obsidian-'));
const cleanup = [];
const t = { after: (f) => cleanup.push(f) };
let failed = 0;
const ok = (name, value, extra = '') => {
	if (!value) failed++;
	console.log(value ? 'PASS' : 'FAIL', name, extra);
};
const holds = (check, ms = 8000) => until(check, ms).then(() => true, () => false);

const SEED = '# Plan\n\nFirst line.\n\nSecond line.\n';
const bundle = path.join(root, 'main.js');

async function boot(name, port) {
	const home = path.join(root, name);
	const vault = path.join(home, 'vault');
	const plugin = path.join(vault, '.obsidian/plugins/livetest');
	for (const dir of [plugin, `${home}/data`, `${home}/run`]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(`${vault}/plan.md`, SEED);
	fs.writeFileSync(`${vault}/other.md`, 'Another note.\n');
	fs.copyFileSync(bundle, `${plugin}/main.js`);
	fs.writeFileSync(`${plugin}/manifest.json`, JSON.stringify({ id: 'livetest', name: 'livetest', version: '0.0.1', minAppVersion: '1.0.0', description: 'x', author: 'x', isDesktopOnly: false }));
	fs.writeFileSync(`${vault}/.obsidian/community-plugins.json`, '["livetest"]');
	fs.writeFileSync(`${home}/data/obsidian.json`, JSON.stringify({ vaults: { abc123: { path: vault, ts: 1, open: true } }, updateDisabled: true }));
	const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: `${home}/cfg`, XDG_RUNTIME_DIR: `${home}/run`, DBUS_SESSION_BUS_ADDRESS: 'disabled:' };
	delete env.WAYLAND_DISPLAY;
	const child = spawn('/opt/obsidian/obsidian', ['--no-sandbox', '--disable-gpu', '--ozone-platform=x11', `--user-data-dir=${home}/data`, `--remote-debugging-port=${port}`], { env, stdio: 'ignore', detached: true });
	// Its own process group, started here: the only thing this ever kills.
	cleanup.push(() => {
		try {
			process.kill(-child.pid, 'SIGKILL');
		} catch {}
	});
	const page = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((p) => p.type === 'page' && p.url.includes('index.html')), 25_000, `window ${name}`);
	const ws = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise((r) => (ws.onopen = r));
	let id = 0;
	const waiting = {};
	ws.onmessage = (m) => {
		const j = JSON.parse(m.data);
		waiting[j.id]?.(j);
		delete waiting[j.id];
	};
	const send = (method, params = {}) => new Promise((r) => ((waiting[++id] = r), ws.send(JSON.stringify({ id, method, params }))));
	const ev = async (expression) => {
		const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
		if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description);
		return r.result?.result?.value;
	};
	await until(() => ev('!!(window.app && app.workspace && app.workspace.layoutReady)'), 25_000, `${name} ready`);
	await ev(`(async () => { await app.plugins.setEnable(true); if (!app.plugins.plugins.livetest) await app.plugins.enablePlugin('livetest'); document.querySelectorAll('.modal-close-button').forEach((x) => x.click()) })()`);
	const pane = (i) => `lt.views()[${i}]`;
	return {
		ev,
		send,
		file: (f = 'plan.md') => fs.readFileSync(`${vault}/${f}`, 'utf8'),
		write: (body, f = 'plan.md') => fs.writeFileSync(`${vault}/${f}`, body),
		doc: (i = 0) => ev(`${pane(i)}.state.doc.toString()`),
		cursor: (after, i = 0) => ev(`(() => { const v = ${pane(i)}; v.dispatch({ selection: { anchor: v.state.doc.toString().indexOf(${JSON.stringify(after)}) + ${after.length} } }); v.focus() })()`),
		type: async (s) => {
			for (const c of s) {
				await send('Input.insertText', { text: c });
				await sleep(4);
			}
		},
		key: async (key, code, modifiers) => {
			for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: code, modifiers });
		},
		shot: async (f) => fs.writeFileSync(f, Buffer.from((await send('Page.captureScreenshot')).result.data, 'base64')),
	};
}

try {
	await esbuild.build({ entryPoints: [fileURLToPath(new URL('./live-obsidian-plugin.js', import.meta.url))], bundle: true, format: 'cjs', platform: 'browser', target: 'es2021', external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*'], outfile: bundle, logLevel: 'warning' });
	const css = await startCss(4180);
	cleanup.push(css.stop);
	const w = await world(css.base, await css.ready());
	const notes = await w.folder('obsidian');
	const note = `${notes}plan.md`;
	await w.put(note, SEED);
	const live = await startLive(t, w, 4181);
	const cable = await proxy(t, 4182, 4181);
	const [a, b] = await Promise.all([boot('a', 4192), boot('b', 4193)]);
	console.log(await a.ev('navigator.userAgent.match(/obsidian\\/\\S+/)?.[0]'));
	const init = (x, who, name, color, extra = {}) => x.ev(`lt.init(${JSON.stringify({ server: live.ws, issuer: css.base, id: w.creds[who].id, secret: w.creds[who].secret, name, color, ...extra })})`);
	const join = (x, url = note, i = 0) => x.ev(`lt.live.join(lt.views()[${i}], ${JSON.stringify(url)})`);
	await init(a, 'alice', 'Ana', '#d9480f');
	await init(b, 'team', 'Ben', '#1971c2', { server: 'ws://127.0.0.1:4182', offlineLimitMs: 3000 });
	await a.ev("lt.open('plan.md')");
	await b.ev("lt.open('plan.md')");
	let at = performance.now();
	ok('both windows join', (await join(a)) && (await join(b)));
	console.log(`two joins: ${(performance.now() - at).toFixed(0)} ms`);

	await a.cursor('First line.');
	await b.cursor('Second line.');
	await Promise.all([a.type(' Ana types this.'), b.type(' Ben types that.')]);
	const both = '# Plan\n\nFirst line. Ana types this.\n\nSecond line. Ben types that.\n';
	ok('typing at once: both agree, nothing lost', await holds(async () => (await a.doc()) === both && (await b.doc()) === both), JSON.stringify(await a.doc()));
	ok("each sees the other's cursor", (await a.ev("!!document.querySelector('.cm-ySelectionCaret')")) && (await b.ev("!!document.querySelector('.cm-ySelectionCaret')")));
	ok('both vault files and the pod hold the same Markdown', await holds(async () => a.file() === both && b.file() === both && (await w.get(note)) === both, 12_000));
	const lat = [];
	for (let i = 0; i < 20; i++) {
		const length = await b.ev('lt.views()[0].state.doc.length');
		at = performance.now();
		await a.type('.');
		while ((await b.ev('lt.views()[0].state.doc.length')) === length);
		lat.push(performance.now() - at);
	}
	console.log(`key to the other window: median ${lat.sort((x, y) => x - y)[10].toFixed(0)} ms, test overhead included`);
	await a.shot(path.join(tmpdir(), 'live-obsidian-ana.png'));

	// Undo takes back one's own typing only.
	await b.cursor('that.');
	await b.type(' Keep me.');
	await holds(async () => (await a.doc()).includes('Keep me.'));
	await sleep(700);
	await a.cursor('types this.');
	await a.type(' UNDOME');
	await holds(async () => (await b.doc()).includes('UNDOME'));
	await a.key('z', 90, 2);
	ok("Ctrl+Z takes back one's own words, not the other's", await holds(async () => !(await b.doc()).includes('UNDOME') && (await b.doc()).includes('Keep me.')), JSON.stringify(await b.doc()));
	await a.ev('app.workspace.activeEditor.editor.undo()');
	await sleep(300);
	ok("the command-palette undo leaves the other's words too", (await b.doc()).includes('Keep me.'), JSON.stringify(await b.doc()));

	// A program writes the note inside one vault, as an assistant or a file sync would.
	a.write(a.file().replace('# Plan', '# Plan by the assistant'));
	ok('a change to the file on disk reaches both windows', await holds(async () => (await b.doc()).includes('by the assistant') && (await a.doc()) === (await b.doc())));
	const once = (s, part) => s.split(part).length === 2;
	let text = await b.doc();
	ok('...and nothing is doubled or dropped', once(text, 'First line.') && once(text, 'Second line.') && once(text, 'Keep me.'), JSON.stringify(text));

	// Two panes of one note.
	await a.ev("lt.open('plan.md', true)");
	await join(a, note, 1);
	await a.cursor('Second line.', 1);
	await a.type(' From pane two.');
	await a.cursor('First line.', 0);
	await a.type(' From pane one.');
	await b.cursor('by the assistant');
	await b.type(', says Ben');
	await sleep(3500);
	const all = await Promise.all([a.doc(0), a.doc(1), b.doc()]);
	ok('two panes and another window stay identical after the autosaves', all[0] === all[1] && all[1] === all[2], JSON.stringify(all));
	ok('...each edit once', ['From pane two.', 'From pane one.', 'says Ben', 'Keep me.'].every((p) => once(all[0], p)), JSON.stringify(all[0]));
	await a.ev('app.workspace.getLeavesOfType("markdown")[1].detach()');

	// The pane moves to another note: the session must not follow it.
	const before = await b.doc();
	await a.ev("lt.open('other.md')");
	await sleep(1500);
	let left = await a.ev('lt.left');
	ok('...after handing the plugin the text the server confirmed', left.length === 1 && left[0].acknowledged === true && left[0].text === before && left[0].url === note, JSON.stringify(left));
	ok('switching the pane to another note leaves the session', (await a.ev(`lt.live.isLive(${JSON.stringify(note)})`)) === false);
	ok('...and neither note gets the other\'s text', (await b.doc()) === before && a.file('other.md') === 'Another note.\n' && (await a.doc()) === 'Another note.\n', JSON.stringify([await b.doc(), await a.doc()]));
	await b.type(' Later.');

	// Coming back with a local copy that differs and was never synced.
	a.write('local only words\n');
	await a.ev('lt.unsynced = true; lt.conflicts.length = 0');
	await a.ev("lt.open('plan.md')");
	await until(async () => (await a.doc()) === 'local only words\n');
	await join(a);
	ok('a differing unsynced local copy is handed over to be kept', JSON.stringify(await a.ev('lt.conflicts')) === JSON.stringify(['local only words\n']), JSON.stringify(await a.ev('lt.conflicts')));
	ok("...then the session's text is shown, and the local one never enters it", (await a.doc()) === (await b.doc()) && !(await b.doc()).includes('local only'));
	ok('the server says the note is open', (await a.ev(`lt.live.noteIsOpen(${JSON.stringify(note)})`)) === true);

	// Read-only.
	const ro = `${notes}ro/`;
	await w.folder('obsidian/ro', { alice: 'r', team: 'rw', live: 'rw' });
	await w.put(`${ro}ro.md`, 'Look only.\n');
	a.write('Look only.\n', 'other.md');
	await a.ev('lt.unsynced = false');
	await a.ev(`lt.live.leave(${JSON.stringify(note)})`);
	await a.ev("lt.open('other.md')");
	await join(a, `${ro}ro.md`);
	await a.cursor('Look');
	await a.type('NOPE');
	ok('a read-only person gets an editor that cannot be typed in', (await a.doc()) === 'Look only.\n' && (await a.ev("lt.statuses.at(-1)")) === 'read-only', JSON.stringify([await a.doc(), await a.ev('lt.statuses.at(-1)')]));
	await a.ev(`lt.live.leave(${JSON.stringify(`${ro}ro.md`)})`);
	await a.type('now ');
	ok('...and an ordinary editor again after leaving', (await a.doc()).includes('now '), JSON.stringify(await a.doc()));

	// Offline past the limit: B leaves before it reconnects, so the typed text stays local.
	await a.ev("lt.open('plan.md')");
	await join(a);
	cable.cut();
	await sleep(300);
	await b.cursor('Later.');
	await b.type(' Typed offline.');
	ok('offline past the limit, the client leaves the session', await holds(async () => (await b.ev(`lt.live.isLive(${JSON.stringify(note)})`)) === false, 12_000), JSON.stringify(await b.ev('lt.statuses')));
	await until(async () => (await b.ev('lt.left')).length, 5000, 'beforeLeave');
	left = await b.ev('lt.left');
	ok('...telling the plugin that text was never confirmed', left.at(-1).acknowledged === false && left.at(-1).text.includes('Typed offline.'), JSON.stringify(left));
	cable.restore();
	await sleep(2500);
	ok('...its offline text stays in its own editor and file', (await b.doc()).includes('Typed offline.') && b.file().includes('Typed offline.'));
	ok('...and never reaches the session or the pod', !(await a.doc()).includes('Typed offline.') && !(await w.get(note)).includes('Typed offline.'));

	// Leaving closes the note on the server.
	await a.ev(`lt.live.leave(${JSON.stringify(note)})`);
	ok('after leaving, the text stays in the editor', (await a.doc()).includes('Later.') || (await a.doc()).includes('Keep me.'));
} catch (error) {
	failed++;
	console.log('ERROR', error.stack);
} finally {
	for (const f of cleanup.reverse()) await f();
	await sleep(500);
	fs.rmSync(root, { recursive: true, force: true });
	process.exit(failed ? 1 : 0);
}
