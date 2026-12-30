import { execFile } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Notice } from './obsidian';
import { askForCheck, keepInSync, Runner } from './runner';

const USAGE = `Syncs a vault folder with its Solid pods, without Obsidian.

  node headless.cjs <vault> [options]

  --dry-run      say what a full sync would do, and change nothing on either side
  --once         one full sync, then stop
  --check        ask the runner already at work for a full check, and say how it went
  --every <n>    minutes between full checks (10)
  --watch <n>    the most notes and folders to be told about by the pods (60)
  --notify       show conflicts and lasting failures on the desktop (notify-send)`;

async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			'dry-run': { type: 'boolean' },
			once: { type: 'boolean' },
			check: { type: 'boolean' },
			every: { type: 'string', default: '10' },
			watch: { type: 'string', default: '60' },
			notify: { type: 'boolean' },
			help: { type: 'boolean' },
		},
	});
	const every = Number(values.every);
	const watch = Number(values.watch);
	if (values.help || positionals.length !== 1 || !(every > 0) || !(watch >= 0)) {
		console.log(USAGE);
		process.exitCode = values.help ? 0 : 2;
		return;
	}
	if (values.notify) {
		Notice.show = (message) => {
			console.log(message);
			execFile('notify-send', ['Solid sync', message], (e) => e && console.error(`notify-send: ${e.message}`));
		};
	}
	const root = path.resolve(positionals[0] as string);

	if (values['dry-run'] || values.once) {
		const runner = new Runner(root, values['dry-run']);
		const { result, error, complete } = await runner.run(false);
		for (const line of [...runner.planned, ...(runner.app.vault.planned ?? [])]) console.log(`would ${line}`);
		console.log(error ? `failed: ${error}` : `${values['dry-run'] ? 'dry run, nothing changed: ' : ''}${result}`);
		for (const line of runner.lastSkipped) console.log(`  ${line}`);
		process.exitCode = complete ? 0 : 1;
		return;
	}

	if (values.check) {
		const { result, error } = await askForCheck(root);
		console.log(error ? `failed: ${error}` : result);
		process.exitCode = error ? 1 : 0;
		return;
	}

	const stop = await keepInSync(root, { every, watch });
	for (const signal of ['SIGTERM', 'SIGINT'] as const) {
		process.once(signal, () => void stop().then(() => process.exit(0)));
	}
}

main().catch((e: unknown) => {
	console.error((e as Error).message);
	process.exit(1);
});
