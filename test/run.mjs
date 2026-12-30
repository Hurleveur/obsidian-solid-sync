/**
 * Runs the suites against a throwaway pod server, started here and gone afterwards.
 *
 *   node test/run.mjs                 every suite
 *   node test/run.mjs scoped runner   those suites
 *
 * SOLID_SERVER names an installed `community-solid-server`; without it npx fetches one.
 * (Not CSS_…: that server reads every variable so named as one of its own options.)
 * PORT picks the server's port (4210). Suites share one server, one pod each time they
 * need one, and run one after the other: several of them hold the clock to a second.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = process.env.PORT ?? '4210';
const SERVER = `http://localhost:${PORT}/`;
const PASSWORD = 'testpassword';
const dir = path.dirname(new URL(import.meta.url).pathname);
const repo = path.dirname(dir);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'solid-sync-tests-'));

const bundle = (entry, out, ...more) =>
	execFileSync(path.join(repo, 'node_modules/.bin/esbuild'), [entry, '--bundle', '--platform=node', `--outfile=${out}`, '--log-level=warning', ...more], { cwd: repo, stdio: 'inherit' });
// Set when several of these run side by side, which would each write the same bundles.
if (!process.env.NO_BUILD) {
	bundle('test/entry.ts', 'test/sync.bundle.mjs', '--format=esm', '--alias:obsidian=./test/obsidian-stub.mjs');
	bundle('src/headless/runner.ts', 'test/headless.bundle.mjs', '--format=esm', '--alias:obsidian=./src/headless/obsidian.ts', '--external:yaml');
	bundle('src/headless/cli.ts', 'headless.cjs', '--format=cjs', '--alias:obsidian=./src/headless/obsidian.ts');
}

const seed = path.join(scratch, 'seed.json');
const account = (email, ...pods) => ({ email, password: PASSWORD, pods: pods.map((name) => ({ name })) });
fs.writeFileSync(seed, JSON.stringify([
	account('t@example.com', 'first'),
	account('guest@example.com', 'guest'),
	account('two@example.com', 'third', 'second'),
	account('one@example.com', 'one'),
]));

const [bin, first] = process.env.SOLID_SERVER ? [process.env.SOLID_SERVER, []] : ['npx', ['-y', '@solid/community-server@7']];
const server = spawn(bin, [...first, '-p', PORT, '-c', '@css:config/default.json', '--seedConfig', seed, '-l', 'error'], { stdio: 'inherit', cwd: scratch, detached: true });
const stop = () => {
	try {
		process.kill(-server.pid);
	} catch {
		// Already gone.
	}
	fs.rmSync(scratch, { recursive: true, force: true });
};
process.on('exit', stop);
process.on('SIGINT', () => process.exit(130));

let up = false;
for (let i = 0; i < 240 && !up; i++) {
	up = await fetch(`${SERVER}.account/`).then((r) => r.ok, () => false);
	if (!up) await new Promise((r) => setTimeout(r, 250));
}
if (!up) throw new Error('the pod server did not start');

const { createClientCredentials } = await import('./sync.bundle.mjs');
const a = await createClientCredentials(SERVER, 't@example.com', PASSWORD);
const b = await createClientCredentials(SERVER, 'guest@example.com', PASSWORD);
const base = {
	...process.env,
	POD_URL: `${SERVER}first/`,
	POD_ID: a.clientId,
	POD_SECRET: a.clientSecret,
	GUEST_ID: b.clientId,
	GUEST_SECRET: b.clientSecret,
	MEMBER_POD: `${SERVER}guest/`,
	MEMBER_ID: b.clientId,
	MEMBER_SECRET: b.clientSecret,
	SERVER: SERVER.slice(0, -1),
	TWO_EMAIL: 'two@example.com',
	ONE_EMAIL: 'one@example.com',
	PASSWORD,
};
const own = {
	repoint: { POD_URL: `${SERVER}first/rp-a/`, POD_URL_2: `${SERVER}first/rp-b/` },
};

// The live ones need real Obsidian windows: see their first lines.
const helpers = ['live-obsidian', 'live-plugin', 'live-windows', 'run', 'obsidian-stub', 'sync.bundle', 'headless.bundle'];
const all = fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).map((f) => f.slice(0, -4)).filter((n) => !helpers.includes(n));
const names = process.argv.slice(2).length ? process.argv.slice(2) : all;
const failed = [];
for (const name of names) {
	const at = Date.now();
	const child = spawn(process.execPath, [path.join(dir, `${name}.mjs`)], { env: { ...base, ...own[name] }, cwd: repo });
	let out = '';
	child.stdout.on('data', (d) => (out += d));
	child.stderr.on('data', (d) => (out += d));
	const code = await new Promise((r) => child.on('close', r));
	console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${name} (${((Date.now() - at) / 1000).toFixed(1)} s)`);
	if (code !== 0) failed.push(name);
	if (code !== 0 || process.env.VERBOSE) console.log(out.trimEnd().split('\n').slice(-60).map((l) => `     ${l}`).join('\n'));
}
console.log(failed.length ? `${failed.length} of ${names.length} failed: ${failed.join(', ')}` : `all ${names.length} passed`);
process.exit(failed.length ? 1 : 0);
