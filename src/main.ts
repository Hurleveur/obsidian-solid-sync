import { Notice, Plugin, TAbstractFile } from 'obsidian';
import {
	migrateSettings,
	SolidSyncSettingTab,
	syncIntervalMs,
	type SolidSyncSettings,
} from './settings';
import { LiveTyping } from './live-typing';
import { LIVE_RECHECK_MS } from './live-status';
import { assignInPlace, clone, mergeData } from './merge';
import { readRunner, REQUEST_FILE, RUNNER_FILE, type RunnerStatus } from './runner-file';
import { ignoreMatcher, isSyncTrigger, runSync, type SyncState } from './sync';

/** Wait for a burst of edits to settle before syncing. */
const CHANGE_DEBOUNCE_MS = 10_000;

/** Vault events arriving just after a run are the run's own writes. */
const QUIET_AFTER_SYNC_MS = 2_000;

/** How long Sync now waits for the runner to do it. */
const RUNNER_ANSWER_MS = 120_000;

/** Outcome of the last run, kept on disk so a failure is visible after the notice fades. */
export interface LastRun {
	at: string;
	result?: string;
	error?: string;
	/** One line per file the run left alone, saying which and why. */
	skipped?: string[];
}

interface PluginData extends SolidSyncSettings {
	state?: SyncState;
	lastRun?: LastRun;
}

export default class SolidSyncPlugin extends Plugin {
	settings!: SolidSyncSettings;
	state: SyncState = {};
	lastRun?: LastRun;
	/** Filled by the run in flight; only a completed one reaches `lastRun`. */
	lastSkipped: string[] = [];
	/** Pod addresses the last run left alone because someone was typing in them live. */
	held = new Set<string>();
	live?: LiveTyping;
	private syncing = false;
	private pending?: number;
	private timer?: number;
	private liveCheck?: number;
	private quietUntil = 0;
	/** A trigger-worthy edit landed while a run was already past that file. */
	private missedDuringSync = false;
	private lastNotice = '';
	/** `data.json` as last read or written, to tell our changes from the runner's. */
	private base: Record<string, unknown> = {};

	async onload() {
		await this.loadSettings();

		this.addRibbonIcon('refresh-cw', 'Sync pod', () => this.sync(true));
		this.addCommand({
			id: 'sync-now',
			name: 'Sync now',
			callback: () => this.sync(true),
		});
		this.addSettingTab(new SolidSyncSettingTab(this.app, this));

		this.register(() => {
			window.clearTimeout(this.pending);
			window.clearTimeout(this.liveCheck);
		});

		// Until layout-ready Obsidian fires `create` for every existing file, and each
		// one would schedule a sync on top of the startup one.
		this.app.workspace.onLayoutReady(() => {
			const changed = (file: TAbstractFile) => this.scheduleSync(file.path);
			this.registerEvent(this.app.vault.on('create', changed));
			this.registerEvent(this.app.vault.on('modify', changed));
			this.registerEvent(this.app.vault.on('delete', changed));
			this.registerEvent(
				this.app.vault.on('rename', (file, oldPath: string) => {
					// A rename is a delete plus a create: either side may be in the folder.
					this.scheduleSync(oldPath);
					changed(file);
				}),
			);
			if (this.settings.syncOnStartup && this.configured()) void this.sync(false, true);
			this.restartTimer();
			this.restartLive();
		});
		this.register(() => void this.live?.stop());
	}

	/** Without a live server nothing of it exists: no status bar item, no listeners. */
	restartLive() {
		if (this.live) this.live.restart();
		else if (this.settings.liveServer) this.live = new LiveTyping(this);
	}

	private configured() {
		return this.settings.pods.length > 0 || this.settings.teamSync;
	}

	/** (Re)starts the timed sync from `syncEveryMinutes`; called again when the setting changes. */
	restartTimer() {
		window.clearInterval(this.timer);
		this.timer = undefined;
		const ms = syncIntervalMs(this.settings.syncEveryMinutes);
		if (!ms) return;
		// Full, because only a full run lists the pods; a scoped one pulls nothing. A tick landing in a run is skipped, not queued.
		this.timer = window.setInterval(() => {
			if (!this.syncing && this.configured()) void this.sync(false, true);
		}, ms);
		this.registerInterval(this.timer);
	}

	/** Debounced sync in response to a vault change. */
	private scheduleSync(path: string) {
		if (!this.settings.syncOnChange) return;
		const ignored = ignoreMatcher(this.settings.ignore);
		const triggers = this.settings.pods.some((pod) =>
			isSyncTrigger(path, pod.folder, false, ignored),
		);
		if (!triggers) return;
		if (this.syncing) {
			// The run already read this file's old state; nothing left in it will
			// see this edit. `sync()`'s `finally` schedules one follow-up once it's
			// done, rather than the edit being silently lost.
			this.missedDuringSync = true;
			return;
		}
		if (Date.now() < this.quietUntil) return;
		window.clearTimeout(this.pending);
		this.pending = window.setTimeout(
			() => void this.sync(),
			CHANGE_DEBOUNCE_MS,
		);
	}

	/**
	 * `manual`: the user asked, so the run shows progress and its outcome even if unchanged.
	 * `full`: visit the whole pod; otherwise only what changed in the vault (see `runSync`).
	 */
	async sync(manual = false, full = manual) {
		if (this.syncing) {
			new Notice('Solid sync already running.');
			return;
		}
		this.syncing = true;
		this.missedDuringSync = false;
		// This run covers any edit still waiting on its debounce.
		window.clearTimeout(this.pending);
		if (await this.runnerStatus()) {
			// Two syncs of one folder would each read the other's writes as edits.
			this.syncing = false;
			if (manual) await this.askRunner();
			return;
		}
		const notice = manual ? new Notice('Syncing pod…', 0) : null;
		try {
			const result = await runSync(this, !full);
			this.lastRun = {
				at: new Date().toISOString(),
				result,
				skipped: this.lastSkipped,
			};
			this.notify(`Solid sync: ${result}`, notice);
		} catch (e) {
			this.lastRun = {
				at: new Date().toISOString(),
				error: (e as Error).message,
			};
			this.notify(`Solid sync failed: ${(e as Error).message}`, notice);
			console.error(e);
		} finally {
			this.syncing = false;
			this.quietUntil = Date.now() + QUIET_AFTER_SYNC_MS;
			await this.saveSettings();
			window.setTimeout(() => notice?.hide(), 8000);
			window.clearTimeout(this.liveCheck);
			if (this.held.size) {
				this.liveCheck = window.setTimeout(() => {
					if (!this.syncing) void this.sync();
				}, LIVE_RECHECK_MS);
			}
			if (this.missedDuringSync) {
				// Same debounce as any other change; an unchanged file won't push
				// again (state already carries its synced mtime and hash), so this
				// costs nothing when nothing after the last read actually moved.
				window.clearTimeout(this.pending);
				this.pending = window.setTimeout(
					() => void this.sync(),
					CHANGE_DEBOUNCE_MS,
				);
			}
		}
	}

	/** The headless runner's status while one is syncing this vault on this computer. */
	private async runnerStatus(): Promise<RunnerStatus | null> {
		const path = `${this.manifest.dir}/${RUNNER_FILE}`;
		const { adapter } = this.app.vault;
		return (await adapter.exists(path)) ? readRunner(await adapter.read(path)) : null;
	}

	private async askRunner() {
		const notice = new Notice('Syncing pod…', 0);
		const asked = new Date().toISOString();
		await this.app.vault.adapter.write(`${this.manifest.dir}/${REQUEST_FILE}`, asked);
		let said = 'the always-on sync did not answer, see its log';
		for (const end = Date.now() + RUNNER_ANSWER_MS; Date.now() < end; ) {
			await new Promise((resolve) => window.setTimeout(resolve, 500));
			const full = (await this.runnerStatus())?.full;
			if (!full || full.started < asked) continue;
			said = full.result ?? `failed: ${full.error}`;
			break;
		}
		await this.absorb();
		notice.setMessage(`Solid sync: ${said}`);
		window.setTimeout(() => notice.hide(), 8000);
	}

	/** An automatic run repeating the last outcome (offline, every edit) stays silent. */
	private notify(msg: string, notice: Notice | null) {
		if (notice) notice.setMessage(msg);
		else if (msg !== this.lastNotice) new Notice(msg, 8000);
		this.lastNotice = msg;
	}

	/** `data.json` as it is now, its settings brought up to date. */
	private async read(): Promise<PluginData> {
		const { state, lastRun, ...saved } = ((await this.loadData()) ?? {}) as Partial<PluginData>;
		return clone({ ...migrateSettings(saved), lastRun, state: state ?? {} });
	}

	async loadSettings() {
		const data = await this.read();
		this.base = clone(data) as unknown as Record<string, unknown>;
		const { state, lastRun, ...settings } = data;
		this.settings = settings;
		this.state = state ?? {};
		this.lastRun = lastRun;
	}

	/**
	 * Takes in what the runner saved since, keeping our own unsaved changes. In place:
	 * a run in flight and an open settings tab both hold on to these objects.
	 */
	private async absorb() {
		const mine = { ...this.settings, lastRun: this.lastRun, state: this.state };
		const disk = await this.read();
		const merged = mergeData(
			this.base,
			mine,
			disk as unknown as Record<string, unknown>,
		);
		const { state, lastRun, ...settings } = merged;
		assignInPlace(this.settings, settings);
		assignInPlace(this.state, state as object);
		this.lastRun = lastRun as LastRun | undefined;
		this.base = clone(disk) as unknown as Record<string, unknown>;
		return merged;
	}

	/** Obsidian's word that `data.json` was changed by something else. */
	async onExternalSettingsChange() {
		await this.absorb();
	}

	async saveSettings() {
		const merged = await this.absorb();
		await this.saveData(merged);
		this.base = clone(merged);
	}

	async saveState() {
		await this.saveSettings();
	}
}
