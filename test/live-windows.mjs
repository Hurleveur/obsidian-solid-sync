// A real Obsidian window on a throwaway vault, driven over its debugging port. Only ever
// opened on a virtual display; see live-obsidian.mjs.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sleep, until } from '../live-server/test/helpers.js';

export async function openWindow({ root, cleanup, name, port, files, plugin: { id, main, data } }) {
	const home = path.join(root, name);
	const vault = path.join(home, 'vault');
	const plugin = path.join(vault, `.obsidian/plugins/${id}`);
	for (const dir of [plugin, `${home}/data`, `${home}/run`]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (const [file, text] of Object.entries(files)) fs.writeFileSync(`${vault}/${file}`, text);
	fs.copyFileSync(main, `${plugin}/main.js`);
	if (data) fs.writeFileSync(`${plugin}/data.json`, JSON.stringify(data));
	fs.writeFileSync(`${plugin}/manifest.json`, JSON.stringify({ id, name: id, version: '0.0.1', minAppVersion: '1.0.0', description: 'x', author: 'x', isDesktopOnly: false }));
	fs.writeFileSync(`${vault}/.obsidian/community-plugins.json`, JSON.stringify([id]));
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
	let calls = 0;
	const waiting = {};
	ws.onmessage = (m) => {
		const j = JSON.parse(m.data);
		waiting[j.id]?.(j);
		delete waiting[j.id];
	};
	const send = (method, params = {}) => new Promise((r) => ((waiting[++calls] = r), ws.send(JSON.stringify({ id: calls, method, params }))));
	const ev = async (expression) => {
		const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
		if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description);
		return r.result?.result?.value;
	};
	await until(() => ev('!!(window.app && app.workspace && app.workspace.layoutReady)'), 25_000, `${name} ready`);
	await ev(`(async () => { await app.plugins.setEnable(true); if (!app.plugins.plugins[${JSON.stringify(id)}]) await app.plugins.enablePlugin(${JSON.stringify(id)}); document.querySelectorAll('.modal-close-button').forEach((x) => x.click()) })()`);
	const pane = (i) => `app.workspace.getLeavesOfType('markdown')[${i}].view.editor.cm`;
	return {
		vault,
		// Not SIGTERM: Obsidian then aborts on its way out, and the desktop reports a crash.
		quit: () => process.kill(-child.pid, 'SIGKILL'),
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
