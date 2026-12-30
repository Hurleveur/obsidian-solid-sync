import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import * as Y from 'yjs';
import { login } from '../login.js';
import { until } from './css.js';

export { until };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function world(pod = process.env.POD, creds = JSON.parse(process.env.CREDS)) {
	const people = {};
	for (const [name, c] of Object.entries(creds)) {
		const me = await login(pod, c.id, c.secret);
		people[name] = { ...me, name, ticket: async (note) => JSON.stringify({ token: me.token(), dpop: await me.proof(note, 'HEAD') }) };
	}
	const { team } = people;
	const ok = async (res) => {
		if (!res.ok) throw new Error(`${res.status} ${res.url}`);
		return res;
	};
	const w = {
		pod,
		creds,
		people,
		put: async (url, body) => ok(await team.fetch(url, { method: 'PUT', headers: { 'content-type': 'text/markdown' }, body })),
		get: async (url) => Buffer.from(await (await ok(await team.fetch(url, { headers: { 'cache-control': 'no-cache' } }))).arrayBuffer()).toString(),
		etag: async (url) => (await ok(await team.fetch(url, { method: 'HEAD' }))).headers.get('etag'),
		delete: async (url) => ok(await team.fetch(url, { method: 'DELETE' })),
		/** A folder of the team's pod with its own access list. */
		async folder(name, access = { alice: 'rw', bob: 'r', live: 'rw' }) {
			const url = `${pod}team/${name}/`;
			const rule = (who, modes) => `<#${who}> a acl:Authorization; acl:agent <${pod}${who}/profile/card#me>; acl:accessTo <./>; acl:default <./>; acl:mode ${modes}.\n`;
			const rules = Object.entries({ team: 'rwc', ...access }).map(([who, m]) =>
				rule(who, ['r', 'w', 'c'].filter((x) => m.includes(x)).map((x) => ({ r: 'acl:Read', w: 'acl:Write', c: 'acl:Control' })[x]).join(', ')),
			);
			await ok(await team.fetch(`${url}.acl`, { method: 'PUT', headers: { 'content-type': 'text/turtle' }, body: `@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n${rules.join('')}` }));
			return url;
		},
	};
	return w;
}

/** The real server as its own process, so that it can be killed. */
export async function startLive(t, w, port, env = {}) {
	const dataDir = env.DATA_DIR ?? mkdtempSync(join(tmpdir(), 'live-data-'));
	const full = {
		PATH: process.env.PATH,
		PORT: String(port),
		DATA_DIR: dataDir,
		ISSUER: w.pod,
		CLIENT_ID: w.creds.live.id,
		CLIENT_SECRET: w.creds.live.secret,
		ALLOWED_PODS: `${w.pod}team/`,
		SAVE_DEBOUNCE_MS: '150',
		SAVE_MAX_WAIT_MS: '600',
		RETRY_MS: '150',
		...env,
	};
	const live = { port, dataDir, env: full, log: '', ws: `ws://127.0.0.1:${port}`, http: `http://127.0.0.1:${port}` };
	live.start = async () => {
		live.child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], { env: full, stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '';
		for (const stream of [live.child.stdout, live.child.stderr]) stream.on('data', (d) => (out += d, live.log += d));
		live.exited = new Promise((done) => live.child.on('exit', done));
		await until(() => out.includes('listening') || (live.child.exitCode !== null && assertExit(out)), 15_000, 'the live server');
	};
	live.kill = async (signal = 'SIGKILL') => {
		live.child.kill(signal);
		return live.exited;
	};
	process.once('exit', () => live.child.kill('SIGKILL'));
	await live.start();
	t.after(async () => {
		await live.kill();
		if (!env.DATA_DIR) rmSync(dataDir, { recursive: true, force: true });
	});
	return live;
}

function assertExit(out) {
	throw new Error(`live server died: ${out}`);
}

/** One person's client, the same library the plugin uses. */
export function join_(t, live, who, note, options = {}) {
	const doc = new Y.Doc();
	const messages = [];
	const socket = new HocuspocusProviderWebsocket({ url: `${options.url ?? live.ws}?client=${options.client ?? crypto.randomUUID()}`, delay: 100, minDelay: 100, maxDelay: 300 });
	const client = { doc, text: doc.getText('content'), messages, refused: null, socket };
	const provider = new HocuspocusProvider({
		websocketProvider: socket,
		name: note,
		document: doc,
		token: options.token ?? (() => who.ticket(note)),
		onStateless: ({ payload }) => messages.push(JSON.parse(payload)),
		onAuthenticationFailed: ({ reason }) => (client.refused = reason),
		onAuthenticated: ({ scope }) => (client.scope = scope),
	});
	provider.attach();
	client.provider = provider;
	client.string = () => client.text.toString();
	client.synced = () => until(() => provider.synced, 20_000, `${who?.name} to sync`).then(() => client);
	client.leave = () => {
		provider.destroy();
		socket.destroy();
	};
	t.after(client.leave);
	return client;
}

/** A network cable that can be pulled: no close frames, just silence and refusals. */
export async function proxy(t, port, target) {
	const sockets = new Set();
	let down = false;
	// Saves wait here while the pod is "slow"; every other request goes through.
	let slow = null;
	let release = () => {};
	const server = net.createServer((a) => {
		if (down) return a.destroy();
		const b = net.connect(target, '127.0.0.1');
		for (const [x, y] of [[a, b], [b, a]]) {
			sockets.add(x);
			x.on('error', () => {});
			x.on('close', () => (sockets.delete(x), y.destroy()));
		}
		b.pipe(a);
		a.on('data', async (chunk) => {
			if (slow && chunk.toString('latin1', 0, 4) === 'PUT ') {
				a.pause();
				await slow;
				a.resume();
			}
			b.write(chunk);
		});
	});
	await new Promise((r) => server.listen(port, '127.0.0.1', r));
	const cut = () => {
		down = true;
		for (const s of sockets) s.destroy();
	};
	t.after(() => (cut(), server.close()));
	const holdWrites = () => (slow = new Promise((r) => (release = r)));
	const releaseWrites = () => ((slow = null), release());
	return { cut, restore: () => (down = false), holdWrites, releaseWrites };
}
