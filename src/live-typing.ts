/**
 * Live typing in this vault: which open notes join a session, and what the sync record
 * must know once they left. The session itself is `live.ts`; Part 2 of
 * docs/plans/always-on-and-live.md says why the two never write one note at once.
 */
import type { Extension } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { MarkdownView, Notice } from 'obsidian';
import { sha256Hex } from './history';
import { LiveSessions, type LiveStatus } from './live';
import { isOpenLive, liveName } from './live-status';
import type SolidSyncPlugin from './main';
import { createFetcher, type Fetcher } from './solid';
import { conflictPath, stripReadOnly } from './sync';

/** After a keystroke is saved, how long until the record says the file is in sync. */
const RECORD_MS = 5_000;
/** Obsidian saves an open note within 2 s of the last change. */
const SAVED_MS = 4_000;
/** A note the live server will not take is not offered again for this long. */
const REFUSED_MS = 10 * 60_000;

/** A server that was away for a moment is asked again soon: until then, typing is an ordinary edit. */
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

const LABEL: Record<LiveStatus, string> = {
	connecting: 'Live: connecting',
	live: 'Live',
	'read-only': 'Live, view only',
	offline: 'Live: offline',
	unsaved: 'Live: not saved to the pod yet',
	deleted: 'Live: deleted on the pod',
	refused: '',
	left: '',
};

const COLORS = ['#d9480f', '#1971c2', '#2f9e44', '#9c36b5', '#c2255c', '#0c8599', '#e67700', '#5f3dc4'];

/** A cursor's name: the team's nick for us, else the name of the pod our WebID is in. */
export function cursorName(webId: string, team: string[]): string {
	const nick = team.find((line) => line.endsWith(` ${webId}`))?.split(' ')[0];
	if (nick) return nick;
	try {
		const { hostname, pathname } = new URL(webId);
		const first = decodeURIComponent(pathname.split('/')[1] ?? '');
		return first && first !== 'profile' ? first : (hostname.split('.')[0] ?? 'someone');
	} catch {
		return 'someone';
	}
}

const cursorColor = (webId: string) =>
	COLORS[Array.from(webId).reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0) % COLORS.length] ?? '#1971c2';

export class LiveTyping {
	/** One array Obsidian keeps; its content changes when the server does. */
	private readonly extensions: Extension[] = [];
	private sessions: LiveSessions | null = null;
	private server = '';
	private login?: Promise<Fetcher>;
	/** The vault path each joined note address was opened from. */
	private readonly paths = new Map<string, string>();
	private readonly status = new Map<string, LiveStatus>();
	private readonly refused = new Map<string, number>();
	private readonly joining = new WeakMap<EditorView, string>();
	private readonly recording = new Map<string, number>();
	private readonly bar: HTMLElement;
	private retry?: number;
	private tries = 0;

	constructor(private readonly plugin: SolidSyncPlugin) {
		this.bar = plugin.addStatusBarItem();
		plugin.registerEditorExtension(this.extensions);
		const { workspace, vault } = plugin.app;
		const refresh = () => this.refresh();
		plugin.registerEvent(
			workspace.on('file-open', () => {
				this.tries = 0;
				this.refresh();
			}),
		);
		plugin.registerEvent(workspace.on('layout-change', refresh));
		plugin.registerEvent(workspace.on('active-leaf-change', refresh));
		plugin.registerEvent(vault.on('rename', refresh));
		plugin.registerEvent(vault.on('modify', (file) => this.saved(file.path)));
		this.restart();
	}

	isLive(url: string): boolean {
		return this.sessions?.isLive(liveName(url)) ?? false;
	}

	/** Called at start and when the server's address or the login changed. */
	restart() {
		void this.stop();
		const { liveServer, clientId, clientSecret, webId, team } = this.plugin.settings;
		if (!liveServer || !clientId || !clientSecret) return;
		let server: string;
		try {
			// `http://` and `https://` become `ws://` and `wss://`.
			server = new URL(liveServer).href.replace(/^http/, 'ws');
		} catch {
			return;
		}
		this.server = liveServer;
		const sessions = new LiveSessions({
			server,
			ticket: async (url) => (await this.fetcher()).ticket!(url),
			name: cursorName(webId, team),
			color: cursorColor(webId),
			onStatus: (url, status) => {
				if (this.sessions === sessions) this.onStatus(url, status);
			},
			onConflict: (url, text) => this.keep(url, text),
			hasUnsyncedEdits: (url) => this.changed(url),
			isLastSynced: async (url, text) => (await this.hashOf(url)) === (await sha256Hex(text)),
			beforeLeave: (url, text, acknowledged) => this.record(url, text, acknowledged),
		});
		this.sessions = sessions;
		this.extensions.push(sessions.extension);
		this.plugin.app.workspace.updateOptions();
		this.refresh();
	}

	async stop() {
		window.clearTimeout(this.retry);
		this.tries = 0;
		for (const timer of this.recording.values()) window.clearTimeout(timer);
		this.recording.clear();
		const old = this.sessions;
		this.sessions = null;
		this.login = undefined;
		this.refused.clear();
		this.status.clear();
		this.show();
		this.extensions.length = 0;
		await old?.destroy();
	}

	private fetcher(): Promise<Fetcher> {
		const { issuer, clientId, clientSecret, pods, roster } = this.plugin.settings;
		const at = issuer || new URL(pods.find((p) => p.url)?.url || roster).origin;
		this.login ??= createFetcher(at, clientId, clientSecret).catch((e: unknown) => {
			// Offline when Obsidian started: the next note tries again.
			this.login = undefined;
			throw e;
		});
		return this.login;
	}

	/** The address of the note at `path`, if it is one a session can hold. */
	private urlOf(path: string): string | null {
		const url = this.plugin.state[path]?.url;
		// Anything else is shown wrapped in a note the pod does not have.
		return path.endsWith('.md') && url?.endsWith('.md') ? liveName(url) : null;
	}

	private *editors() {
		for (const leaf of this.plugin.app.workspace.getLeavesOfType('markdown')) {
			const { view } = leaf;
			if (!(view instanceof MarkdownView) || !view.file) continue;
			// Undocumented, and the only way from a pane to its CodeMirror editor.
			const editor = (view.editor as unknown as { cm?: EditorView }).cm;
			if (editor) yield { view, editor, path: view.file.path };
		}
	}

	/** Makes the open editors and the sessions agree. */
	private refresh() {
		if (!this.sessions) return;
		for (const { editor, path } of this.editors()) {
			const url = this.urlOf(path);
			if (!url) this.sessions.detach(editor);
			else void this.join(editor, path, url);
		}
		this.show();
	}

	private async join(editor: EditorView, path: string, url: string) {
		const { sessions } = this;
		if (!sessions || this.joining.get(editor) === url) return;
		if (Date.now() - (this.refused.get(url) ?? 0) < REFUSED_MS) return;
		// We may only read it: the file says so in a property the pod's note lacks.
		const text = editor.state.doc.toString();
		if (stripReadOnly(text) !== text) return;
		this.joining.set(editor, url);
		try {
			// Asked first, so a server that is away leaves an ordinary editor behind.
			if (!sessions.isLive(url) && (await isOpenLive(this.server, await this.fetcher(), url)) === null) {
				this.later();
				return;
			}
			const still = [...this.editors()].some((e) => e.editor === editor && this.urlOf(e.path) === url);
			if (!still || this.sessions !== sessions) return;
			this.paths.set(url, path);
			await sessions.join(editor, url);
		} catch (e) {
			console.error(e);
			this.later();
		} finally {
			if (this.joining.get(editor) === url) this.joining.delete(editor);
		}
	}

	private later() {
		window.clearTimeout(this.retry);
		this.retry = window.setTimeout(() => {
			this.tries++;
			this.refresh();
		}, RETRY_MS[Math.min(this.tries, RETRY_MS.length - 1)]);
	}

	private onStatus(url: string, status: LiveStatus) {
		const before = this.status.get(url);
		if (status === 'live') this.tries = 0;
		if (status === 'refused') this.refused.set(url, Date.now());
		if (status === 'refused' || status === 'left') this.status.delete(url);
		else this.status.set(url, status);
		// Left while still on screen: too long offline. It goes on as a file until then.
		if (status === 'left') this.later();
		if (status !== before && (status === 'unsaved' || status === 'deleted')) {
			const name = this.paths.get(url) ?? url;
			new Notice(
				status === 'deleted'
					? `${name} was deleted on the pod. What you type in it is no longer saved there.`
					: `${name} cannot be saved to the pod right now. The live server keeps trying.`,
				10_000,
			);
		}
		this.show();
	}

	private show() {
		const path = this.plugin.app.workspace.getActiveFile()?.path;
		const url = path ? this.urlOf(path) : null;
		const status = url ? this.status.get(url) : undefined;
		this.bar.setText(status ? LABEL[status] : '');
	}

	/** Text the session will not contain, kept beside the note as a sync would. */
	private async keep(url: string, text: string) {
		const path = this.paths.get(url);
		if (!path) return;
		const { vault } = this.plugin.app;
		const copy = conflictPath(path, new Date().toISOString());
		await vault.create(copy, text);
		new Notice(`Both you and someone else changed ${path}. Your version is in ${copy}.`, 10_000);
	}

	private hashOf = async (url: string) => {
		const path = this.paths.get(url);
		return path ? this.plugin.state[path]?.hash : undefined;
	};

	/** Whether an editor or the file holds words the last sync did not. */
	private async changed(url: string): Promise<boolean> {
		const path = this.paths.get(url);
		const file = path ? this.plugin.app.vault.getFileByPath(path) : null;
		if (!path || !file) return false;
		const synced = await this.hashOf(url);
		const texts = [...this.editors()].filter((e) => e.path === path).map((e) => e.editor.state.doc.toString());
		if (!texts.length) texts.push(await this.plugin.app.vault.read(file));
		for (const text of texts) if ((await sha256Hex(text)) !== synced) return true;
		return false;
	}

	/** Obsidian wrote the file. Quitting gives no time to record, so it is done as we go. */
	private saved(path: string) {
		const url = this.urlOf(path);
		if (!url || !this.sessions?.isLive(url) || this.recording.has(url)) return;
		this.recording.set(
			url,
			window.setTimeout(() => {
				this.recording.delete(url);
				const now = this.sessions?.confirmed(url);
				if (now !== undefined) void this.record(url, now, true, 0);
			}, RECORD_MS),
		);
	}

	/**
	 * Marks the file as synced at `text`: others may go on typing after us, and an
	 * older file must then be updated, not taken for an edit of ours.
	 */
	private async record(url: string, text: string, acknowledged: boolean, wait = SAVED_MS) {
		const path = this.paths.get(url);
		if (!path || !acknowledged) return;
		const { vault } = this.plugin.app;
		for (const end = Date.now() + wait; ; ) {
			const file = vault.getFileByPath(path);
			if (!file) return;
			const mtime = file.stat.mtime;
			if ((await vault.read(file)) === text) {
				const entry = this.plugin.state[path];
				if (!entry || liveName(entry.url) !== url) return;
				this.plugin.state[path] = { ...entry, local: mtime, hash: await sha256Hex(text) };
				await this.plugin.saveState();
				return;
			}
			if (Date.now() >= end) return;
			await new Promise((resolve) => window.setTimeout(resolve, 100));
		}
	}
}
