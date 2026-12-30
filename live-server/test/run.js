// One pod server for the whole run, then the test files side by side.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { startCss } from './css.js';

const here = new URL('.', import.meta.url);
const files = readdirSync(here).filter((f) => f.endsWith('.test.js')).map((f) => new URL(f, here).pathname);
const css = await startCss(4100);
let code = 1;
try {
	const env = { ...process.env, POD: css.base, CREDS: JSON.stringify(await css.ready()) };
	const child = spawn(process.execPath, ['--test', `--test-concurrency=${files.length}`, '--test-timeout=120000', ...process.argv.slice(2), ...files], { env, stdio: 'inherit' });
	code = await new Promise((done) => child.on('exit', done));
} finally {
	css.stop();
}
process.exit(code ?? 1);
