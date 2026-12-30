// A throwaway Community Solid Server with seeded throwaway accounts, on localhost only.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PEOPLE = ['team', 'alice', 'bob', 'carol', 'live'];

export async function until(check, ms = 20_000, what = 'condition') {
	const end = Date.now() + ms;
	for (;;) {
		try {
			const value = await check();
			if (value) return value;
		} catch (error) {
			if (Date.now() > end) throw error;
		}
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 20));
	}
}

async function credentials(base, name) {
	const call = async (url, token, body) => {
		const res = await fetch(url, {
			method: body ? 'POST' : 'GET',
			headers: { ...(token && { authorization: `CSS-Account-Token ${token}` }), ...(body && { 'content-type': 'application/json' }) },
			body: body && JSON.stringify(body),
		});
		if (!res.ok) throw new Error(`${url} ${res.status}`);
		return res.json();
	};
	const index = `${base}.account/`;
	const login = (await call(index)).controls.password.login;
	const { authorization } = await call(login, undefined, { email: `${name}@example.com`, password: 'throwaway-pw' });
	const { controls } = await call(index, authorization);
	const made = await call(controls.account.clientCredentials, authorization, { name, webId: `${base}${name}/profile/card#me` });
	return { id: made.id, secret: made.secret };
}

export async function startCss(port, base = `http://localhost:${port}/`) {
	const dir = mkdtempSync(join(tmpdir(), 'live-css-'));
	const seed = join(dir, 'seed.json');
	writeFileSync(seed, JSON.stringify(PEOPLE.map((p) => ({ email: `${p}@example.com`, password: 'throwaway-pw', pods: [{ name: p }] }))));
	const bin = fileURLToPath(new URL('../node_modules/@solid/community-server/bin/server.js', import.meta.url));
	const child = spawn(process.execPath, [bin, '-c', '@css:config/default.json', '-p', String(port), '-b', base, '-l', 'error', '--seedConfig', seed], { stdio: ['ignore', 'ignore', 'inherit'] });
	const stop = () => {
		child.kill('SIGKILL');
		rmSync(dir, { recursive: true, force: true });
	};
	// A test cut off by its time limit must not leave a server holding the port.
	process.once('exit', stop);
	try {
		// Asked at its public address, which is the only one it answers for.
		await until(async () => (await fetch(base)).status < 500, 60_000, 'the pod server');
		return { base, stop, ready: async () => {
			const creds = {};
			await until(async () => (creds.team = await credentials(base, 'team')), 30_000, 'the seeded accounts');
			for (const p of PEOPLE.slice(1)) creds[p] = await credentials(base, p);
			return creds;
		} };
	} catch (error) {
		stop();
		throw error;
	}
}
