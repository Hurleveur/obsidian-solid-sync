/**
 * The plugin side of live typing: binds an editor to the note's session on the live
 * server. Knows nothing of vault files; the caller says which note an editor shows.
 * The contract is Part 2 of docs/plans/always-on-and-live.md.
 */

import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { AnnotationType, Compartment, EditorState, Extension, Prec, StateEffect, Transaction } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin } from '@codemirror/view';
import { editorInfoField, requestUrl, TFile } from 'obsidian';
import { yCollab, ySyncAnnotation, yUndoManagerKeymap } from 'y-codemirror.next';
import * as Y from 'yjs';

export type LiveStatus =
	| 'connecting'
	| 'live'
	| 'read-only'
	/** Disconnected; the session is kept for `offlineLimitMs`. */
	| 'offline'
	/** The server cannot save to the pod and keeps trying. */
	| 'unsaved'
	/** The note was deleted on the pod; nothing is saved any more. */
	| 'deleted'
	| 'refused'
	| 'left';

export interface LiveOptions {
	/** `wss://…` address of the live server. */
	server: string;
	/** A fresh one-use ticket for the note: `Fetcher.ticket`, or `makeTicket`. */
	ticket(noteUrl: string): Promise<string>;
	name: string;
	/** `#rrggbb` of this person's cursor. */
	color: string;
	onStatus(noteUrl: string, status: LiveStatus): void;
	/** Text the session will not contain: keep it, as a conflict copy. */
	onConflict(noteUrl: string, text: string): void | Promise<void>;
	/** Whether the file holds edits that never reached the pod. */
	hasUnsyncedEdits(noteUrl: string): boolean | Promise<boolean>;
	/**
	 * Whether `text` is what this device last synced. Edits made here on top of it are
	 * then nobody else's concern, and are typed into the session instead of set aside.
	 */
	isLastSynced?(noteUrl: string, text: string): Promise<boolean>;
	/**
	 * Awaited before the disconnect of a note that was joined: record `text` as synced.
	 * `acknowledged` is false when the live server has not confirmed every local change.
	 */
	beforeLeave(noteUrl: string, text: string, acknowledged: boolean): void | Promise<void>;
	offlineLimitMs?: number;
}

/**
 * The join ticket, from the same DPoP material `createFetcher` signs requests with:
 * `ticket = (url) => makeTicket(token, proof, url)`, after renewing a token that is
 * about to run out (the pod's last an hour, and nothing here would see a 401).
 */
export async function makeTicket(
	accessToken: string,
	proof: (url: string, method: string) => Promise<string>,
	noteUrl: string,
): Promise<string> {
	return JSON.stringify({ token: accessToken, dpop: await proof(noteUrl, 'HEAD') });
}

/** Reasons from the server that trying again cannot change. */
const FINAL = ['permission-denied', 'too large'];
const RETRY_MS = 2000;
/** How long a leave waits for the server to confirm the last keystrokes. */
const ACK_MS = 2000;
/**
 * Before edits made here are typed into the session: a sync that started just before it
 * may be uploading the same words, and the server would then add them a second time.
 */
const UPLOAD_MS = 1500;

interface Session {
	url: string;
	doc: Y.Doc;
	text: Y.Text;
	provider: HocuspocusProvider;
	socket: HocuspocusProviderWebsocket;
	views: Map<EditorView, Bound>;
	readOnly: boolean;
	ready: Promise<boolean>;
	settle(joined: boolean): void;
	joined: boolean;
	/** Nothing more may be sent: the text now travels through the file. */
	dead: boolean;
	/** When the connection was lost, or null while there is one. */
	lostAt: number | null;
	/** Last heartbeat: a gap means the machine slept. */
	seenAt: number;
	heartbeat: number;
}

interface Bound {
	/** Present in the editor exactly as long as the editor shows this note. */
	marker: ViewPlugin<{ destroy(): void }>;
	/** Set once the editor shows the session. */
	collab?: Extension;
}

const syncAnnotation = ySyncAnnotation as unknown as AnnotationType<unknown>;

/** The parts of Obsidian's `TextFileView` behind an editor that reloads it from disk. */
interface FileView {
	file: TFile | null;
	saving: boolean;
	lastSavedData: string | null;
	loadFileInternal?: (this: FileView, file: TFile, clear: boolean) => Promise<void>;
}

const fileView = (view: EditorView) => view.state.field(editorInfoField, false) as unknown as FileView | undefined;

/**
 * Obsidian merges one pane's save into the other panes of the file that have unsaved
 * changes. Panes of a session already hold that text, so the merge would insert it twice.
 * shortcut: a save by another plugin of text the session already has still merges twice.
 */
function ignoreSiblingSaves(view: EditorView, views: Session['views']): () => void {
	const own = fileView(view);
	const load = own?.loadFileInternal;
	if (!own || !load) return () => {};
	const replaced = async (file: TFile, clear: boolean): Promise<void> => {
		const writer = [...views.keys()].map(fileView).find((other) => other !== own && other?.file === file && other.saving);
		if (clear || !writer) return load.call(own, file, clear);
		// The base of this pane's next merge with a change from outside.
		own.lastSavedData = writer.lastSavedData;
	};
	own.loadFileInternal = replaced;
	return () => {
		if (own.loadFileInternal === replaced) delete own.loadFileInternal;
	};
}

const readOnlyExtension: Extension = [
	EditorState.readOnly.of(true),
	EditorView.editable.of(false),
	// Also stops a reload from disk, which the server would ignore and the editor keep.
	EditorState.transactionFilter.of((tr) => (tr.docChanged && !tr.annotation(syncAnnotation) ? [] : tr)),
];

// Other people's typing stays out of the editor's own undo history.
const remoteNotUndoable = EditorState.transactionExtender.of((tr) =>
	tr.annotation(syncAnnotation) ? { annotations: Transaction.addToHistory.of(false) } : null,
);

export class LiveSessions {
	private readonly compartment = new Compartment();
	/** Register with `registerEditorExtension`, so a reconfigured editor keeps its binding. */
	readonly extension: Extension = this.compartment.of([]);
	private readonly sessions = new Map<string, Session>();
	private readonly leaving = new Map<string, Promise<void>>();
	/** Lets the server tell this device's clean leave from another's lost connection. */
	private readonly client = crypto.randomUUID();
	private readonly limit: number;

	constructor(private readonly options: LiveOptions) {
		this.limit = options.offlineLimitMs ?? 5 * 60_000;
	}

	/** Whether the note has a session, joining and leaving included: a sync must leave it alone. */
	isLive(noteUrl: string): boolean {
		return this.sessions.has(noteUrl) || this.leaving.has(noteUrl);
	}

	/** The session's text, once the server has every change made here; otherwise nothing. */
	confirmed(noteUrl: string): string | undefined {
		const session = this.sessions.get(noteUrl);
		if (!session?.joined || session.dead || session.lostAt !== null) return undefined;
		return session.readOnly || session.provider.unsyncedChanges === 0 ? session.text.toJSON() : undefined;
	}

	/**
	 * Shows the note's session in `view`, which must be showing that note now.
	 * Resolves false when the editor moved on or the session ended first.
	 */
	async join(view: EditorView, noteUrl: string): Promise<boolean> {
		const current = this.sessions.get(noteUrl);
		const already = current?.views.get(view);
		if (current && already && view.plugin(already.marker)) return current.ready;
		this.detach(view);
		const session = current ?? this.open(noteUrl);
		const before = view.state.doc.toString();
		const restore = ignoreSiblingSaves(view, session.views);
		const marker: Bound['marker'] = ViewPlugin.define(() => ({
			destroy: () => {
				restore();
				this.gone(session, view, marker);
			},
		}));
		const bound: Bound = { marker };
		session.views.set(view, bound);
		this.apply(view, [marker]);
		if (!(await session.ready) || !(await this.show(session, view, bound, before))) return false;
		this.status(session);
		return true;
	}

	/** The editor is about to show something else. */
	detach(view: EditorView): void {
		for (const session of this.sessions.values()) {
			const bound = session.views.get(view);
			// Reconfiguring destroys the marker, which ends the session with its last editor.
			if (bound && view.plugin(bound.marker)) this.apply(view, []);
			else if (bound) this.gone(session, view, bound.marker);
		}
	}

	/** The editors go back to ordinary ones at once; resolves when disconnected. */
	leave(noteUrl: string, status: LiveStatus = 'left'): Promise<void> {
		const session = this.sessions.get(noteUrl);
		if (!session) return this.leaving.get(noteUrl) ?? Promise.resolve();
		this.sessions.delete(noteUrl);
		session.settle(false);
		const views = [...session.views.keys()];
		session.views.clear();
		for (const view of views) this.apply(view, []);
		const done: Promise<void> = this.end(session, session.text.toJSON()).finally(() => {
			if (this.leaving.get(noteUrl) === done) this.leaving.delete(noteUrl);
			this.options.onStatus(noteUrl, status);
		});
		this.leaving.set(noteUrl, done);
		return done;
	}

	async destroy(): Promise<void> {
		await Promise.all([...this.sessions.keys()].map((url) => this.leave(url)));
	}

	private async end(session: Session, text: string): Promise<void> {
		const connected = () => session.lostAt === null && !session.dead;
		// The server never confirms anything to a reader, who has nothing to send.
		const confirmed = () => session.readOnly || session.provider.unsyncedChanges === 0;
		const until = Date.now() + ACK_MS;
		while (session.joined && connected() && !confirmed() && Date.now() < until) {
			await new Promise((resolve) => window.setTimeout(resolve, 20));
		}
		const acknowledged = connected() && confirmed();
		// What was reported as not delivered must not be delivered later.
		if (!acknowledged) session.dead = true;
		try {
			if (session.joined) await this.options.beforeLeave(session.url, text, acknowledged);
		} finally {
			window.clearInterval(session.heartbeat);
			session.provider.destroy();
			session.socket.destroy();
			session.doc.destroy();
		}
	}

	/** Whether anyone holds the note open, or the pod is still owed its text. Throws when the server cannot say. */
	async noteIsOpen(noteUrl: string): Promise<boolean> {
		const url = new URL('status', this.options.server.replace(/^ws/, 'http').replace(/\/?$/, '/'));
		url.searchParams.set('note', noteUrl);
		// requestUrl, because the live server sends no CORS headers.
		const res = await requestUrl({ url: url.href, headers: { 'x-solid-ticket': await this.options.ticket(noteUrl) } });
		return (res.json as { open: boolean }).open;
	}

	private apply(view: EditorView, extension: Extension, changes?: { from: number; to: number; insert: string }): void {
		const effects =
			this.compartment.get(view.state) === undefined
				? StateEffect.appendConfig.of(this.compartment.of(extension))
				: this.compartment.reconfigure(extension);
		view.dispatch({ effects, changes, annotations: Transaction.addToHistory.of(false) });
	}

	private gone(session: Session, view: EditorView, marker: Bound['marker']): void {
		if (session.views.get(view)?.marker !== marker) return;
		session.views.delete(view);
		// Later, because an editor may not be touched while it is being torn down, and
		// the same note may be joined again at once.
		queueMicrotask(() => {
			if (!session.views.size && this.sessions.get(session.url) === session) void this.leave(session.url);
		});
	}

	private status(session: Session): void {
		this.options.onStatus(session.url, session.readOnly ? 'read-only' : 'live');
	}

	private async show(session: Session, view: EditorView, bound: Bound, before: string): Promise<boolean> {
		const here = () => session.views.get(view) === bound && view.plugin(bound.marker) !== null;
		// A leave of this note that is still recording decides what counts as unsynced.
		await this.leaving.get(session.url);
		let kept: string | undefined;
		let waited = false;
		for (;;) {
			if (!here()) return false;
			const local = view.state.doc.toString();
			const shown = [...session.views.values()].some((other) => other !== bound && other.collab);
			const atRisk =
				local !== session.text.toJSON() &&
				local !== kept &&
				// A second pane only repeats the file, unless someone typed in it meanwhile.
				(local !== before || (!shown && (await this.options.hasUnsyncedEdits(session.url))));
			const theirs = session.text.toJSON();
			if (atRisk && !session.readOnly && (await this.options.isLastSynced?.(session.url, theirs))) {
				if (!waited) {
					waited = true;
					await new Promise((resolve) => window.setTimeout(resolve, UPLOAD_MS));
					continue;
				}
				if (!here()) return false;
				// Somebody typed while we asked: look again.
				if (session.text.toJSON() !== theirs) continue;
				const { from, to, insert } = difference(theirs, view.state.doc.toString());
				session.doc.transact(() => {
					session.text.delete(from, to - from);
					session.text.insert(from, insert);
				});
				break;
			}
			if (atRisk) {
				await this.options.onConflict(session.url, local);
				kept = local;
			} else if (here() && view.state.doc.toString() === local) {
				break;
			}
		}
		// The collaboration extension assumes the editor already holds the session's text.
		bound.collab = [
			yCollab(session.text, session.provider.awareness),
			Prec.high(keymap.of(yUndoManagerKeymap)),
			remoteNotUndoable,
		];
		this.apply(view, this.extensionsFor(session, bound), difference(view.state.doc.toString(), session.text.toJSON()));
		return true;
	}

	private extensionsFor(session: Session, bound: Bound): Extension {
		return [bound.marker, bound.collab ?? [], session.readOnly ? readOnlyExtension : []];
	}

	private setReadOnly(session: Session, readOnly: boolean): void {
		if (session.readOnly === readOnly) return;
		session.readOnly = readOnly;
		for (const [view, bound] of session.views) {
			if (bound.collab) this.apply(view, this.extensionsFor(session, bound));
		}
		if (session.joined) this.status(session);
	}

	/** Offline too long: typed text may reach the note through the file instead, never both. */
	private expired(session: Session): boolean {
		const now = Date.now();
		if ((session.lostAt !== null && now - session.lostAt > this.limit) || now - session.seenAt > this.limit) {
			session.dead = true;
			queueMicrotask(() => {
				if (this.sessions.get(session.url) === session) void this.leave(session.url);
			});
		}
		return session.dead;
	}

	private open(url: string): Session {
		const doc = new Y.Doc();
		let settle: Session['settle'] = () => {};
		const ready = new Promise<boolean>((resolve) => (settle = resolve));
		const session = {
			url,
			doc,
			text: doc.getText('content'),
			views: new Map<EditorView, Bound>(),
			readOnly: false,
			ready,
			settle,
			joined: false,
			dead: false,
			lostAt: null,
			seenAt: Date.now(),
		} as unknown as Session;
		this.sessions.set(url, session);
		this.options.onStatus(url, 'connecting');

		const expired = () => this.expired(session);
		// Every byte to the server passes here, including what was queued while offline.
		class Guarded extends WebSocket {
			send(data: Parameters<WebSocket['send']>[0]): void {
				if (!expired()) super.send(data);
			}
		}
		const server = new URL(this.options.server);
		server.searchParams.set('client', this.client);
		session.socket = new HocuspocusProviderWebsocket({ url: server.href, WebSocketPolyfill: Guarded });

		const current = () => this.sessions.get(url) === session;
		const retry = () =>
			window.setTimeout(() => {
				if (current()) void session.provider.authenticate();
			}, RETRY_MS);
		session.provider = new HocuspocusProvider({
			websocketProvider: session.socket,
			name: url,
			document: doc,
			token: async () => {
				if (expired()) throw new Error('offline too long');
				return this.options.ticket(url);
			},
			onAuthenticated: ({ scope }) => this.setReadOnly(session, scope === 'readonly'),
			onAuthenticationFailed: ({ reason }) => {
				if (!current()) return;
				if (FINAL.includes(reason)) void this.leave(url, 'refused');
				else retry();
			},
			onSynced: () => {
				const wasLost = session.lostAt !== null;
				session.lostAt = null;
				session.joined = true;
				session.settle(true);
				if (wasLost && current()) this.status(session);
			},
			onDisconnect: () => {
				if (session.lostAt !== null) return;
				session.lostAt = Date.now();
				if (current()) this.options.onStatus(url, 'offline');
			},
			onClose: () => {
				// The socket is up, so the server ended this one document: ask to come back.
				if (current() && String(session.socket.status) === 'connected') retry();
			},
			onStateless: ({ payload }) => this.message(session, payload),
		});
		session.provider.setAwarenessField('user', {
			name: this.options.name,
			color: this.options.color,
			colorLight: `${this.options.color}44`,
		});
		session.provider.attach();
		session.heartbeat = window.setInterval(
			() => {
				if (!expired()) session.seenAt = Date.now();
			},
			Math.min(this.limit / 4, 5000),
		);
		return session;
	}

	private message(session: Session, payload: string): void {
		const message = JSON.parse(payload) as { type: string; text: string; write: boolean; ok: boolean };
		if (message.type === 'clash') void this.options.onConflict(session.url, message.text);
		else if (message.type === 'access') this.setReadOnly(session, !message.write);
		else if (message.type === 'refused') void this.leave(session.url, 'refused');
		else if (message.type === 'deleted') this.options.onStatus(session.url, 'deleted');
		else if (message.type === 'save' && !message.ok) this.options.onStatus(session.url, 'unsaved');
		else if (message.type === 'save') this.status(session);
	}
}

/** The one span that turns `from` into `to`, so the cursor stays where it can. */
function difference(from: string, to: string): { from: number; to: number; insert: string } {
	let start = 0;
	while (start < from.length && from[start] === to[start]) start++;
	let end = 0;
	while (end < from.length - start && end < to.length - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end++;
	return { from: start, to: from.length - end, insert: to.slice(start, to.length - end) };
}
