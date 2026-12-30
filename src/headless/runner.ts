/**
 * The plugin's sync on a vault folder, without Obsidian: run when the folder changes,
 * when a pod says something changed, and in full every few minutes.
 *
 *   node headless.cjs <vault> [--once] [--dry-run] [--every 10] [--watch 60]
 *
 * It uses the plugin's own `data.json`, so there is one login and one sync record.
 * README § Without Obsidian says how to keep it running.
 */
import fs from 'node:fs';
import path from 'node:path';
import type SolidSyncPlugin from '../main';
import type { LastRun } from '../main';
import { assignInPlace, clone, mergeData } from '../merge';
import { HEARTBEAT_MS, readRunner, REQUEST_FILE, RUNNER_FILE, type RunnerStatus } from '../runner-file';
import { LIVE_RECHECK_MS } from '../live-status';
import { migrateSettings, type SolidSyncSettings } from '../settings';
import { anonymousFetch, createFetcher, listContainer, NO_CACHE, type Fetcher } from '../solid';
import { ignoreMatcher, isSyncTrigger, LOG_DIR, parentUrl, podPrefix, runSync, urlFor, type SyncState } from '../sync';
import { Notice, Vault, writeAtomic } from './obsidian';
import { PodWatcher, watchFolder } from './watch';

/** After the last write to the folder; a note being typed is saved every 2 s or so. */
const SETTLE_MS = 2_000;
/** And at most this long after the first, for someone who does not stop typing. */
const SETTLE_AT_MOST_MS = 10_000;
/** Notifications of one change come in a burst. */
const GATHER_MS = 300;
/** Between tries while a pod does not answer. */
const RETRY_MS = [5_000, 15_000, 60_000, 300_000];

type Data = Record<string, unknown>;

export class Runner {
	settings!: SolidSyncSettings;
	state: SyncState = {};
	lastRun?: LastRun;
	lastSkipped: string[] = [];
	held = new Set<string>();
	readonly app: { vault: Vault; fileManager: { trashFile: (f: { path: string }) => Promise<void> } };
	/** Every request that would have changed a pod, in a dry run. */
	readonly planned: string[] = [];
	/** `data.json` as last read or written: what tells our changes from the plugin's. */
	private base: Data = {};
	private login?: { key: string; fetcher: Fetcher };

	constructor(
		readonly root: string,
		readonly dryRun = false,
	) {
		const vault = new Vault(root, dryRun);
		this.app = { vault, fileManager: { trashFile: (f) => vault.trash(f) } };
		this.load();
	}

	file(name: string) {
		return path.join(this.root, '.obsidian/plugins/solid-sync', name);
	}

	/** The file as it is now, its settings brought up to date. */
	private read(): Data {
		const { state, lastRun, ...saved } = this.parse();
		return clone({
			...migrateSettings(saved as Partial<SolidSyncSettings>),
			lastRun,
			state: state ?? {},
		});
	}

	private parse(): Data {
		// The plugin does not write it in one step; half a file is worth a second look.
		for (let attempt = 0; ; attempt++) {
			try {
				return JSON.parse(fs.readFileSync(this.file('data.json'), 'utf8')) as Data;
			} catch (e) {
				if (!(e instanceof SyntaxError) || attempt === 10) throw e;
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
			}
		}
	}

	load() {
		this.base = this.read();
		const { state, lastRun, ...settings } = clone(this.base);
		this.settings = settings as unknown as SolidSyncSettings;
		this.state = state as SyncState;
		this.lastRun = lastRun as LastRun | undefined;
		if (this.dryRun) Object.assign(this.settings, { history: false, syncLog: false });
	}

	/** Our changes, on top of whatever the plugin saved since: its own changes win. */
	async saveSettings() {
		if (this.dryRun) return;
		const disk = this.read();
		const mine = { ...this.settings, lastRun: this.lastRun, state: this.state } as unknown as Data;
		const merged = mergeData(this.base, disk, mine);
		if (JSON.stringify(merged) !== JSON.stringify(disk)) {
			writeAtomic(this.file('data.json'), JSON.stringify(merged, null, 2));
		}
		const { state, lastRun, ...settings } = merged;
		assignInPlace(this.settings, settings);
		assignInPlace(this.state, state as object);
		this.lastRun = lastRun as LastRun | undefined;
		this.base = clone(merged);
	}

	async saveState() {
		await this.saveSettings();
	}

	/** One login kept between runs: they are seconds apart when people are working. */
	async fetcher(): Promise<Fetcher> {
		const { issuer, clientId, clientSecret, pods, roster } = this.settings;
		if (!clientId || !clientSecret) return this.guarded(anonymousFetch);
		const at = issuer || new URL(pods.find((p) => p.url && p.folder)?.url || roster).origin;
		const key = JSON.stringify([at, clientId, clientSecret]);
		if (this.login?.key !== key) {
			this.login = { key, fetcher: this.guarded(await createFetcher(at, clientId, clientSecret)) };
		}
		return this.login.fetcher;
	}

	/** In a dry run, nothing that would change a pod is sent. */
	private guarded(inner: Fetcher): Fetcher {
		if (!this.dryRun) return inner;
		const fetcher: Fetcher = async (url, init) => {
			const method = init?.method ?? 'GET';
			if (method === 'GET' || method === 'HEAD') return inner(url, init);
			this.planned.push(`${method} ${decodeURIComponent(url)}`);
			return new Response(null, { status: 200 });
		};
		fetcher.webId = inner.webId;
		fetcher.ticket = inner.ticket;
		return fetcher;
	}

	/** Returns whether every pod answered. `scope` as in `runSync`. */
	async run(scope: false | string[]): Promise<{ complete: boolean; result?: string; error?: string }> {
		this.load();
		const before = this.lastRun;
		let faults = 0;
		try {
			const inner = await this.fetcher();
			const fetcher: Fetcher = async (url, init) => {
				try {
					const res = await inner(url, init);
					if (res.status >= 500) faults++;
					return res;
				} catch (e) {
					faults++;
					throw e;
				}
			};
			fetcher.webId = inner.webId;
			fetcher.ticket = inner.ticket;
			const result = await runSync(this as unknown as SolidSyncPlugin, scope, fetcher);
			this.lastRun = { at: new Date().toISOString(), result, skipped: this.lastSkipped };
			// The same outcome again is not worth a write of the whole record.
			if (before?.result === result && same(before.skipped, this.lastSkipped)) this.lastRun = before;
			await this.saveSettings();
			return { complete: faults === 0, result };
		} catch (e) {
			const error = (e as Error).message;
			if (before?.error !== error) this.lastRun = { at: new Date().toISOString(), error };
			await this.saveSettings();
			return { complete: false, error };
		}
	}
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface Options {
	/** Minutes between full checks. */
	every: number;
	/** The most notes and folders to be told about. */
	watch: number;
	log?: (line: string) => void;
}

/** Keeps a vault in sync until the returned function is called. */
export async function keepInSync(root: string, { every, watch, log = console.log }: Options) {
	const runner = new Runner(root);
	const holder = fs.existsSync(runner.file(RUNNER_FILE)) && readRunner(fs.readFileSync(runner.file(RUNNER_FILE), 'utf8'));
	if (holder && holder.pid !== process.pid && isAlive(holder.pid)) {
		throw new Error(`another runner (process ${holder.pid}) is already at work on this vault`);
	}

	let stopped = false;
	let full: RunnerStatus['full'];
	let wantFull = true;
	let wantLocal = false;
	const announced = new Set<string>();
	/** What each sync log said when last read, so only its new lines are acted on. */
	const logs = new Map<string, string>();
	/** The pods whose log folder may be read, or is not there yet. */
	const logged = new Set<string>();
	/** Looks again at notes left alone because someone was typing in them live. */
	let liveCheck: ReturnType<typeof setTimeout> | undefined;
	let failures = 0;
	let lastLeft = '';

	const pods = () =>
		runner.settings.pods
			.filter((p) => p.url && p.folder)
			.map((p) => ({ root: p.url.endsWith('/') ? p.url : `${p.url}/`, prefix: podPrefix(p.folder), folder: p.folder }));

	const watcher = new PodWatcher(
		() => runner.fetcher(),
		(urls) => {
			for (const url of urls) announced.add(url);
			wake(GATHER_MS);
		},
	);

	/** The notes new log lines name: every edit by a teammate's plugin, wherever it is. */
	const readLog = async (url: string): Promise<string[]> => {
		const pod = pods().find((p) => url.startsWith(p.root));
		if (!pod) return [];
		const res = await (await runner.fetcher())(url, { headers: NO_CACHE });
		if (!res.ok) return [];
		const text = await res.text();
		const seen = logs.get(url) ?? '';
		logs.set(url, text);
		return (text.startsWith(seen) ? text.slice(seen.length) : text)
			.split('\n')
			.map((line) => /^- \S+Z (?:pushed|deleted) (.+)$/.exec(line)?.[1])
			.filter((p): p is string => Boolean(p))
			.map((p) => runner.state[pod.prefix + p]?.url ?? urlFor(pod.root, pod.prefix, pod.prefix + p));
	};
	const isLog = (url: string) => !url.endsWith('/') && parentUrl(url).endsWith(`/${LOG_DIR}/`);

	/** Read before a full check, so a line written during it is still new after it. */
	const findLogs = async () => {
		const fetcher = await runner.fetcher();
		for (const { root } of pods()) {
			const listing = await listContainer(fetcher, `${root}${LOG_DIR}/`).catch((e: { status?: number }) => {
				if (e.status === 403 || e.status === 401) logged.delete(root);
				else logged.add(root);
			});
			if (listing) logged.add(root);
			for (const child of listing?.children ?? []) if (!child.isContainer) await readLog(child.url);
		}
	};

	/** Logs first, then the notes changed last and their folders, up to the limit. */
	const chooseTopics = () => {
		const topics = new Map<string, string>();
		const add = (url: string, root: string) => {
			if (topics.size < watch) topics.set(url, root);
		};
		const all = pods();
		for (const { root } of all) {
			if (logged.has(root)) add(`${root}${LOG_DIR}/`, root);
			for (const url of logs.keys()) if (url.startsWith(root)) add(url, root);
		}
		const recent = Object.values(runner.state)
			.map((s) => ({ url: s.url, at: Date.parse(s.pod) || 0 }))
			.sort((a, b) => b.at - a.at);
		for (const { url } of recent) {
			if (topics.size >= watch) break;
			const pod = all.find((p) => url.startsWith(p.root));
			if (!pod) continue;
			add(parentUrl(url), pod.root);
			add(url, pod.root);
		}
		watcher.set(topics);
	};

	const beat = () =>
		writeAtomic(
			runner.file(RUNNER_FILE),
			JSON.stringify({ at: new Date().toISOString(), pid: process.pid, watching: watcher.open, full } satisfies RunnerStatus),
		);

	const turn = async () => {
		const isFull = wantFull;
		const urls = [...announced];
		wantFull = wantLocal = false;
		announced.clear();
		const started = new Date().toISOString();
		let outcome: Awaited<ReturnType<Runner['run']>>;
		try {
			if (isFull) await findLogs();
			const named: string[] = [];
			for (const url of urls.filter(isLog)) named.push(...(await readLog(url)));
			outcome = await runner.run(isFull ? false : [...new Set([...urls, ...named])]);
		} catch (e) {
			outcome = { complete: false, error: (e as Error).message };
		}
		if (outcome.complete) failures = 0;
		else {
			// Nothing announced is forgotten, and only a full check knows what was missed.
			wantFull = true;
			const wait = RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)] ?? 0;
			// Once per outage, when it is no longer a passing one.
			if (failures === RETRY_MS.length + 1) {
				new Notice(`Solid sync keeps failing: ${outcome.error ?? 'a pod does not answer'}. It goes on trying.`);
			}
			wake(wait, true);
		}
		if (isFull) full = { started, result: outcome.result, error: outcome.error };
		if (outcome.error) log(`failed: ${outcome.error}`);
		else {
			// What moved, always; what was left alone, when a full check finds it changed.
			const left = isFull ? runner.lastSkipped.join('\n  ') : lastLeft;
			if (left !== lastLeft || /\b[1-9]\d* (?!skipped|ignored)/.test(outcome.result ?? '')) {
				log([outcome.result, ...(left === lastLeft ? [] : [left])].join('\n  '));
			}
			lastLeft = left;
		}
		clearTimeout(liveCheck);
		if (runner.held.size) {
			const held = [...runner.held];
			liveCheck = setTimeout(() => {
				for (const url of held) announced.add(url);
				wake(0);
			}, LIVE_RECHECK_MS);
		}
		chooseTopics();
		beat();
	};

	// One run at a time; whatever comes in meanwhile is the next one's.
	let timer: ReturnType<typeof setTimeout> | undefined;
	let due = Infinity;
	let running: Promise<void> | null = null;
	const wake = (ms: number, retry = false) => {
		if (stopped) return;
		// While a pod is away its retry is the next run, whatever happens here.
		if (failures > 0 && !retry && due !== Infinity) return;
		const at = Date.now() + ms;
		if (at >= due && !retry) return;
		clearTimeout(timer);
		due = at;
		timer = setTimeout(() => {
			due = Infinity;
			if (running) return;
			running = turn()
				.catch((e: unknown) => log(`failed: ${(e as Error).message}`))
				.finally(() => {
					running = null;
					if (wantFull || wantLocal || announced.size) wake(GATHER_MS);
				});
		}, ms);
	};

	let firstChange = 0;
	let settle: ReturnType<typeof setTimeout> | undefined;
	const unwatch = watchFolder(root, (changed) => {
		const ignored = ignoreMatcher(runner.settings.ignore);
		if (!pods().some((p) => isSyncTrigger(changed, p.folder, false, ignored))) return;
		const now = Date.now();
		if (!firstChange) firstChange = now;
		clearTimeout(settle);
		settle = setTimeout(
			() => {
				firstChange = 0;
				wantLocal = true;
				wake(0);
			},
			Math.max(0, Math.min(SETTLE_MS, firstChange + SETTLE_AT_MOST_MS - now)),
		);
	});

	const requests = fs.watch(path.dirname(runner.file(REQUEST_FILE)), (_event, name) => {
		if (name !== REQUEST_FILE || !fs.existsSync(runner.file(REQUEST_FILE))) return;
		fs.rmSync(runner.file(REQUEST_FILE), { force: true });
		failures = 0;
		wantFull = true;
		wake(0);
	});
	const heartbeat = setInterval(beat, HEARTBEAT_MS);
	const timed = setInterval(() => {
		wantFull = true;
		wake(0);
	}, every * 60_000);

	beat();
	wake(0);

	return async () => {
		stopped = true;
		clearTimeout(timer);
		clearTimeout(settle);
		clearTimeout(liveCheck);
		clearInterval(heartbeat);
		clearInterval(timed);
		unwatch();
		requests.close();
		watcher.close();
		// The run in flight finishes: cut short, it would leave notes moved but unrecorded.
		await running;
		fs.rmSync(runner.file(RUNNER_FILE), { force: true });
	};
}

/** A full check by the runner at work on this vault, and its outcome. */
export async function askForCheck(root: string, waitMs = 180_000): Promise<{ result?: string; error?: string }> {
	const file = (name: string) => path.join(root, '.obsidian/plugins/solid-sync', name);
	const status = () => (fs.existsSync(file(RUNNER_FILE)) ? readRunner(fs.readFileSync(file(RUNNER_FILE), 'utf8')) : null);
	if (!status()) return { error: 'no runner is at work on this vault' };
	const asked = new Date().toISOString();
	fs.writeFileSync(file(REQUEST_FILE), asked);
	for (const end = Date.now() + waitMs; Date.now() < end; ) {
		await new Promise((resolve) => setTimeout(resolve, 500));
		const full = status()?.full;
		if (full && full.started >= asked) return full;
	}
	return { error: `no answer in ${waitMs / 1000} s` };
}

function isAlive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === 'EPERM';
	}
}
