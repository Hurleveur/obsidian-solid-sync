/**
 * Two-way sync between pod containers and vault folders, one folder per pod.
 *
 * Assumes a single editor at a time: change detection compares each side against
 * the state recorded at the last sync, so no clock comparison between machines is
 * needed. When both sides moved, nothing is overwritten — the pod copy is written
 * beside the local one for the user to merge.
 *
 * Every pod is addressed with the same identity, and each one decides what that
 * identity may do. Write access is discovered, never configured: what a pod refuses
 * is reported and recorded, never retried into an error that stops the run.
 */

import { Notice, TFile, Vault, normalizePath } from 'obsidian';
import type SolidSyncPlugin from './main';
import { HOLD_MS, isOpenLive } from './live-status';
import { History, sha256Hex } from './history';
import { applySharing, parseMembers, sharedTarget, wantedAccess, type ShareRecord } from './share';
import type { PodConfig } from './settings';
import { applyRoster } from './team';
import {
	anonymousFetch,
	canWriteFrom,
	createFetcher,
	listAll,
	NO_CACHE,
	walk,
	type Fetcher,
	type PodResource,
} from './solid';

/** Per-pod-folder directory of sync logs, one `<writer>.md` per person. */
export const LOG_DIR = '_sync-log';

export interface FileState {
	url: string;
	pod: string;
	local: number;
	/**
	 * SHA-256 of the resource's content as last synced (pushed or pulled), hex.
	 * A backstop against a stale server timestamp: if the pod's current bytes
	 * still hash to this, nothing really changed there, whatever `modified`
	 * says. Absent on state written before this existed — treated as "unknown",
	 * never as "no change".
	 */
	hash?: string;
	/** The note's own `.acl` as this device last left it; carried over every rewrite. */
	share?: ShareRecord;
	/** Since when a change waits for a live typing server that does not answer. */
	held?: string;
}

export type SyncState = Record<string, FileState>;

interface Report {
	pulled: number;
	pushed: number;
	deletedLocal: number;
	deletedRemote: number;
	conflicts: string[];
	skipped: string[];
	/**
	 * Paths left out of the sync by an ignore rule. A count, not a list: these are
	 * the one outcome the user asked for, and at the vault root there can be
	 * thousands of them — naming each would bury the skips that need acting on.
	 */
	ignored: number;
	/** Pod addresses left alone because someone is, or may be, typing in them live. */
	held: Set<string>;
}

/**
 * How a pod resource is represented in the vault.
 *  note    — markdown, stored verbatim
 *  wrapped — RDF and other pod text, fenced inside a note
 *  raw     — everything else (images, PDFs, HTML, audio), copied byte for byte
 */
type Kind = 'note' | 'wrapped' | 'raw';

/** Pod text worth reading as source rather than as an opaque attachment. */
const WRAPPED =
	/^(text\/(turtle|plain)|application\/((ld\+)?json|n-triples|n-quads|trig|rdf\+xml))$/;

const EXTENSION = /\.[a-z0-9]+$/i;

function classify(r: PodResource, rel: string): Kind {
	if (r.contentType === 'text/markdown' || rel.endsWith('.md')) return 'note';
	// A resource with no extension is a pod RDF resource (profile/card and the
	// like), even when the server declines to say so.
	if (WRAPPED.test(r.contentType) || !EXTENSION.test(rel)) return 'wrapped';
	return 'raw';
}

const MIME: Record<string, string> = {
	md: 'text/markdown',
	txt: 'text/plain',
	html: 'text/html',
	htm: 'text/html',
	css: 'text/css',
	csv: 'text/csv',
	json: 'application/json',
	ttl: 'text/turtle',
	pdf: 'application/pdf',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	avif: 'image/avif',
	bmp: 'image/bmp',
	svg: 'image/svg+xml',
	mp3: 'audio/mpeg',
	wav: 'audio/wav',
	m4a: 'audio/mp4',
	ogg: 'audio/ogg',
	flac: 'audio/flac',
	mp4: 'video/mp4',
	webm: 'video/webm',
	mov: 'video/quicktime',
	mkv: 'video/x-matroska',
};

const mimeOf = (path: string) =>
	MIME[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';

/**
 * The synced folder as the prefix every path below it is built from: `Pod/` for a
 * folder, and the empty string for the whole vault, which is what `/` in the box
 * means. The root has to be an empty prefix rather than a slash — paths are joined
 * by concatenation, and `/note.md` is not a vault path.
 *
 * An unset folder is `''` in the settings and must never be handed here: the pod is
 * not configured, and reading that as the root would sync the entire vault into it.
 * Every caller checks `pod.folder` for truth first.
 */
export function podPrefix(folder: string): string {
	const f = normalizePath(folder);
	return !f || f === '/' || f === '.' ? '' : `${f}/`;
}

const RE_SPECIAL = /[.+^${}()|[\]\\]/g;

/**
 * One ignore line to a test, in the shape people already know from `.gitignore`:
 * `Attachments/` for a folder, `*.png` for a kind of file, `Pod/Media/` for one
 * exact place. A line containing a slash names a path from the vault root; a line
 * without one names a file or folder wherever it sits. Matching is case-insensitive,
 * since two vault paths differing only in case are a mistake, not two files.
 *
 * Left out until someone asks: `!` negation, `**`, and escaped metacharacters.
 */
function toRegExp(line: string): RegExp | null {
	const trimmed = line.trim();
	if (!trimmed || trimmed.startsWith('#')) return null;
	const p = trimmed.replace(/^\/+|\/+$/g, '');
	if (!p) return null;
	const glob = p
		.replace(RE_SPECIAL, '\\$&')
		.replace(/\*/g, '[^/]*')
		.replace(/\?/g, '[^/]');
	// The tail is what makes a pattern name a folder and everything under it as
	// readily as a single file; the head is what makes a bare name match at any depth.
	return new RegExp(`^${p.includes('/') ? '' : '(?:.*/)?'}${glob}(?:/|$)`, 'i');
}

/**
 * Paths that are not part of any pod — not pushed, not pulled, not read as missing.
 * Two rules, and the first is not a setting:
 *
 *  - Anything under a dot-folder inside the synced folder. That is where Obsidian
 *    keeps the vault's own configuration, this plugin's `data.json` among it, and
 *    the pod credentials in that. Syncing the vault root must not be able to publish
 *    them, and an ignore list the user has to remember to write is not that promise.
 *    Obsidian's index leaves dot-folders out of `getFiles()` today; this does not
 *    depend on it continuing to.
 *  - The user's own patterns, matched against the full vault path — what the file
 *    explorer shows, so a pattern means what it looks like it means.
 *
 * The prefix is passed per call rather than baked in: one matcher serves every pod,
 * and only the part of the path below the pod's own folder is its business.
 *
 * Defaulted rather than required: settings saved before this existed have no list,
 * and a missing key must not cost a container. Reading one straight out of stored
 * data is what makes that a live possibility rather than a hypothetical.
 */
export function ignoreMatcher(
	patterns: string[] = [],
): (path: string, prefix: string) => boolean {
	const rules = patterns
		.map(toRegExp)
		.filter((r): r is RegExp => r !== null);
	return (path, prefix) =>
		path
			.slice(prefix.length)
			.split('/')
			.some((segment) => segment.startsWith('.')) ||
		rules.some((re) => re.test(path));
}

/**
 * Whether a vault event should schedule a sync. Kept separate from the timer
 * plumbing so the rules stay testable: only files inside the synced folder count,
 * ignored files are not the pod's business, conflict copies are local scratch, and
 * the plugin's own writes must not retrigger it while a run is in flight.
 *
 * The ignore test matters most at the vault root, where `.obsidian/workspace.json`
 * is rewritten constantly and would otherwise keep a sync permanently 10s away.
 */
export function isSyncTrigger(
	path: string,
	folder: string,
	busy: boolean,
	ignored?: (path: string, prefix: string) => boolean,
): boolean {
	if (busy || !folder) return false;
	const prefix = podPrefix(folder);
	if (!path.startsWith(prefix)) return false;
	if (ignored?.(path, prefix)) return false;
	// The sync log is written by the run itself (and pulled from teammates), so
	// it must not schedule another one.
	return !CONFLICT_COPY.test(path) && !path.startsWith(prefix + LOG_DIR + '/');
}

/**
 * The folder another pod already claims, if `folder` would collide with it — `null`
 * when it is free. Only the very same folder collides: nesting is how one pod is
 * filed inside another, and the innermost folder owns a path. Two pods on one folder
 * have no innermost, so neither could own anything there.
 */
export function folderClash(
	pods: PodConfig[],
	index: number,
	folder: string,
): string | null {
	if (!folder.trim()) return null;
	const f = podPrefix(folder);
	for (const [i, pod] of pods.entries()) {
		if (i === index || !pod.folder) continue;
		// Compared as prefixes so the vault root collides with itself however it was
		// typed. Two pods over one folder is the one case that has no innermost owner,
		// and at the root it is also the case that mirrors the whole vault twice.
		if (f === podPrefix(pod.folder)) return pod.folder;
	}
	return null;
}

/**
 * Vault folder prefixes inside `folder` that another pod already owns. A pod filed
 * inside another one keeps its own notes: sync scans a folder with `startsWith`, so
 * without this the outer pod would treat them as its own and push them into its own
 * container. A folder is owned as soon as it is set, even on a row with no URL yet —
 * a half-filled row must not leave its notes to the pod above it.
 *
 * A pod on the vault root has an empty prefix, so every other configured folder sits
 * inside it. That is the whole point of syncing the root, and it is also what stops
 * the root pod from swallowing the pods that were already there.
 */
export function nestedFolders(pods: PodConfig[], folder: string): string[] {
	// `''` is a row with no folder yet and `/` is the vault root, and the two must not
	// be read as each other: one claims nothing, the other claims everything.
	if (!folder.trim()) return [];
	const f = podPrefix(folder);
	return pods
		.map((p) => (p.folder ? podPrefix(p.folder) : ''))
		.filter((other) => other !== '' && other !== f && other.startsWith(f));
}

/**
 * Synced paths that belong to `folder` and to nothing else — everything under it bar
 * what a pod still configured inside it keeps, since a nested pod's entries name its
 * own container and outlive the folder above them. Used when a pod row is removed:
 * its notes stay, but its history has to go with it or no run will ever visit those
 * entries again to refresh or drop them.
 */
export function ownedBy(
	state: SyncState,
	folder: string,
	remaining: PodConfig[],
): string[] {
	// An unset folder owns nothing. Read as the root it would own everything, and
	// removing a half-filled row would drop every other pod's history with it.
	if (!folder.trim()) return [];
	const prefix = podPrefix(folder);
	const nested = nestedFolders(remaining, folder);
	return Object.keys(state).filter(
		(path) =>
			path.startsWith(prefix) && !nested.some((n) => path.startsWith(n)),
	);
}

/** Conflict copies live in the synced folder but are local scratch — never pushed. */
const CONFLICT_COPY = / \(pod conflict [^)]*\)(\.[^./]+)?$/;

/** Tag goes before the extension, so the copy stays the same kind of file. */
export function conflictPath(path: string, podModified: string): string {
	const tag = ` (pod conflict ${podModified.replace(/[:.]/g, '-') || 'unknown'})`;
	const dot = path.lastIndexOf('.');
	return dot > path.lastIndexOf('/')
		? path.slice(0, dot) + tag + path.slice(dot)
		: path + tag;
}

const fence = (contentType: string) =>
	({ 'text/turtle': 'turtle', 'application/ld+json': 'json' })[contentType] ??
	contentType.split('/')[1]?.replace(/^.*\+/, '') ??
	'text';

/**
 * Non-markdown pod text becomes a note with its source fenced and the URL in
 * properties. `canWrite` is what the pod said about this resource, so
 * `solid-readonly` states a permission and never a kind — absent when the pod
 * grants write, and absent again when it sent no header at all, since a server
 * that has refused nothing must not be quoted as refusing.
 */
export function wrapNonMarkdown(
	r: PodResource,
	body: string,
	canWrite: boolean | undefined,
): string {
	return [
		'---',
		`solid-url: ${r.url}`,
		`solid-content-type: ${r.contentType || 'unknown'}`,
		...(canWrite === false ? ['solid-readonly: true'] : []),
		'---',
		'',
		'```' + fence(r.contentType),
		body.trimEnd(),
		'```',
		'',
	].join('\n');
}

/** The one property added to a note, and only to one the pod refuses us. */
const READONLY = '---\nsolid-readonly: true\n';

/**
 * Says in the note that this resource is not ours to change, so the vault answers
 * that before an edit rather than after one is refused. A markdown note is stored
 * byte for byte, so this is the single exception to that — and it applies only
 * where the pod actually refused, never to a note you can write.
 */
export function markReadOnly(note: string): string {
	// Into the note's own properties when it has them: a second frontmatter block
	// is not frontmatter, it is body text with dashes in it.
	return note.startsWith('---\n')
		? READONLY + note.slice(4)
		: `${READONLY}---\n${note}`;
}

/**
 * What the resource itself holds, with our presentation of it taken back off —
 * `null` when the note is too mangled to say. This is what the two sides are
 * compared on, so how we present a resource can change without that ever reading
 * as the resource changing.
 */
function podText(kind: Kind, note: string): string | null {
	return kind === 'wrapped'
		? (unwrapNonMarkdown(note)?.body ?? null)
		: stripReadOnly(note);
}

/** Reverses `markReadOnly`, and leaves a note that was never marked untouched. */
export function stripReadOnly(note: string): string {
	if (!note.startsWith(READONLY)) return note;
	const rest = note.slice(READONLY.length);
	// The note had no properties of its own, so the block we opened closes with it.
	return rest.startsWith('---\n') ? rest.slice(4) : `---\n${rest}`;
}

const WRAP_PATTERN =
	/^---\n(?:.*\n)*?solid-content-type: (.+)\n(?:.*\n)*?---\n\n```[^\n]*\n([\s\S]*?)\n```\n?$/;

/**
 * Reverses `wrapNonMarkdown`, so an edit to the fenced source can be sent back.
 * Tolerates extra properties, including `solid-readonly: true` from notes pulled
 * by an older version: the wrapper is ours, and only the fenced body is the pod's.
 */
export function unwrapNonMarkdown(
	note: string,
): { body: string; contentType: string } | null {
	const m = WRAP_PATTERN.exec(note);
	return m ? { contentType: m[1] ?? '', body: m[2] ?? '' } : null;
}

/**
 * Writes one pulled resource and returns the mtime it landed with. The mtime is all
 * either caller wants, and it is the one thing a `TFile` cannot be trusted for here:
 * the write just moved it, and a handle taken before the write still carries the old
 * one — recorded, that makes the note we have just written read as a local edit next
 * run and be pushed straight back.
 *
 * `getFileByPath` answers from Obsidian's index, `adapter.exists` from the disk, and
 * the two disagree more often than they look like they should: a file arriving from
 * git or another sync, anything under a dot-folder, or simply the index not having
 * caught up yet. Asking `create` for a path already on disk throws, so the three
 * cases are kept apart — index hit, disk hit, genuinely new.
 */
async function writeFile(
	vault: Vault,
	path: string,
	content: string | ArrayBuffer,
): Promise<number> {
	const dir = path.slice(0, path.lastIndexOf('/'));
	if (dir && !(await vault.adapter.exists(dir))) {
		await vault.createFolder(dir);
	}
	const text = typeof content === 'string';
	const existing = vault.getFileByPath(path);
	if (existing) {
		if (text) await vault.modify(existing, content);
		else await vault.modifyBinary(existing, content);
	} else if (await vault.adapter.exists(path)) {
		if (text) await vault.adapter.write(path, content);
		else await vault.adapter.writeBinary(path, content);
	} else {
		const created = text
			? await vault.create(path, content)
			: await vault.createBinary(path, content);
		return created.stat.mtime;
	}
	// The index first: its mtime is the one `getFiles` will report next run, and
	// comparing against anything else would read as an edit nobody made.
	return (
		vault.getFileByPath(path)?.stat.mtime ??
		(await vault.adapter.stat(path))?.mtime ??
		0
	);
}

/**
 * Both sides changed since the last sync — but only their timestamps are known to
 * differ, and a re-save with no edit or a pod re-serialising a resource moves a
 * timestamp without moving a byte. Comparing content is what stops those from
 * breeding a conflict copy identical to the note it sits beside.
 */
export async function matchesLocal(
	vault: Vault,
	file: TFile,
	podCopy: string | ArrayBuffer,
): Promise<boolean> {
	if (typeof podCopy === 'string') return podCopy === (await vault.read(file));
	const local = new Uint8Array(await vault.readBinary(file));
	const pod = new Uint8Array(podCopy);
	return local.length === pod.length && local.every((b, i) => b === pod[i]);
}

/**
 * Synced paths whose vault file is gone. Each is read as a local deletion on every
 * run and, with pod deletions off, skipped forever — so the pod copy is never
 * pulled again. Dropping the state entry is what makes the next sync fetch it back.
 */
export function deletedLocally(
	state: SyncState,
	exists: (path: string) => boolean,
): string[] {
	return Object.keys(state).filter((path) => !exists(path));
}

/**
 * Synced paths under `folder` whose recorded resource does not live in `root`. Only
 * pointing a pod at a different container leaves these behind, and each one then
 * describes the pod that used to be mirrored here rather than the one that is.
 *
 * Read as history they are wrong in every direction: the resource now at that path
 * looks like a note deleted locally and is never pulled, a note the new pod lacks
 * looks like one it deleted and is trashed, and a local edit is pushed to the old
 * pod's URL. Forgetting them is what lets the run rediscover the path from scratch.
 */
export function staleBindings(
	state: SyncState,
	folder: string,
	root: string,
	claimed: (path: string) => boolean,
): string[] {
	const prefix = podPrefix(folder);
	return Object.keys(state).filter(
		(path) =>
			path.startsWith(prefix) &&
			// A pod filed inside this folder keeps its own entries, and they name its
			// own container. To this pod every one of them looks stale, and acting on
			// that would drop another pod's history and trash the notes behind it.
			!claimed(path) &&
			!state[path]?.url.startsWith(root),
	);
}

/**
 * `scoped`: what an edit triggers. Only paths changed in the vault since they last
 * synced are visited, against listings of their own folders, so the pod's other
 * changes wait for the next full run (startup, or one the user starts). Given a list
 * of pod URLs instead of `true`, what those notes and folders hold is visited too:
 * they are what a pod announced as changed.
 *
 * `login`: a fetcher to reuse, for a caller that syncs often enough to keep one.
 */
export async function runSync(
	plugin: SolidSyncPlugin,
	scope: boolean | string[] = false,
	login?: Fetcher,
): Promise<string> {
	const scoped = scope !== false;
	// A note left alone while it is typed in is asked about on every run until it is let go.
	const announced = [...new Set([...(Array.isArray(scope) ? scope : []), ...(plugin.held ?? [])])];
	const { issuer, clientId, clientSecret, roster, teamSync } = plugin.settings;
	const first = plugin.settings.pods.find((p) => p.url && p.folder);
	const authenticated = Boolean(clientId && clientSecret);
	// With team sync on and no rows yet, the rows come from the team.
	if (!first && !(teamSync && (roster || authenticated))) {
		throw new Error('Add a pod container URL and a vault folder first.');
	}

	// One identity for every pod: Solid-OIDC has each pod resolve our WebID back to
	// this issuer, so the token minted here is what we present everywhere.
	const fetcher: Fetcher =
		login ??
		(authenticated
			? await createFetcher(
					issuer || new URL(first?.url || roster).origin,
					clientId,
					clientSecret,
				)
			: anonymousFetch);

	const report: Report = {
		pulled: 0,
		pushed: 0,
		deletedLocal: 0,
		deletedRemote: 0,
		conflicts: [],
		skipped: [],
		ignored: 0,
		held: new Set(),
	};

	if (teamSync && !scoped) await applyRoster(plugin, fetcher, report.skipped);
	const { pods } = plugin.settings;
	const configured = pods.filter((p) => p.url && p.folder);

	// A half-filled row is easy to leave behind after selecting Add pod, and
	// silently syncing nothing looks identical to the pod being empty.
	for (const pod of pods) {
		if (!pod.url) report.skipped.push(`${pod.folder || 'a pod'} (no URL set)`);
		else if (!pod.folder) report.skipped.push(`${pod.url} (no vault folder set)`);
	}

	for (const pod of configured) {
		try {
			await syncPod(plugin, pod, fetcher, report, authenticated, scoped, announced);
		} catch (e) {
			// One unreachable pod must not stop the others.
			report.skipped.push(`${pod.folder} (${(e as Error).message})`);
		}
	}

	// The summary can only carry a count, and a count says nothing about which file
	// or why. Hand the reasons back so the settings tab can show them: a skip is the
	// one outcome the user has to act on, and it is the one they cannot see.
	plugin.lastSkipped = report.skipped;
	plugin.held = report.held;
	await plugin.saveState();
	return summarize(report, authenticated);
}

async function syncPod(
	plugin: SolidSyncPlugin,
	pod: PodConfig,
	fetcher: Fetcher,
	report: Report,
	authenticated: boolean,
	scoped: boolean,
	announced: string[],
): Promise<void> {
	const { pushDeletions, maxFileMB } = plugin.settings;
	const root = pod.url.endsWith('/') ? pod.url : `${pod.url}/`;
	const prefix = podPrefix(pod.folder);

	// Paths a pod filed inside this one owns. Left out of both sides entirely: not
	// pulled, not pushed, not deleted, and not read as missing.
	const nested = nestedFolders(plugin.settings.pods, pod.folder);
	const claimed = (path: string) => nested.some((n) => path.startsWith(n));

	// The same treatment, for the paths the user has said are not the pod's business.
	// Counted rather than listed, and counted once per path however many sides it
	// turned up on — a rule that matches a thousand attachments is working, not
	// reporting a thousand problems.
	const ignore = ignoreMatcher(plugin.settings.ignore);
	const ignored = new Set<string>();
	const isIgnored = (path: string) => {
		if (!ignore(path, prefix)) return false;
		if (!ignored.has(path)) {
			ignored.add(path);
			report.ignored++;
		}
		return true;
	};

	const vault = plugin.app.vault;
	const state: SyncState = plugin.state;

	// Local history: whatever this run overwrites or deletes is stored first. A
	// failed backup throws out of the path's branch, which the loop below reports as
	// a skip — the path keeps both its copies.
	const hist = plugin.settings.history
		? new History(
				vault.adapter,
				`${vault.configDir}/plugins/solid-sync/history`,
				root,
				(path, message) => report.skipped.push(`${path} (${message})`),
			)
		: null;

	// Left by a pod repointed at another container while keeping its folder. Dropped
	// before anything reads them, so every branch below sees the folder as this pod
	// has never synced it — which, for the container now configured, it has not.
	//
	// The file each one left in the vault is the old container's copy. Untouched
	// since we wrote it, it is that pod's data and not the user's work, so it is not
	// held as local: it would read as an edit against a pod that has never seen it,
	// and the two would be filed as a conflict with the old container's copy keeping
	// the name. Edited since, it is the user's, and stays — as a note this folder's
	// pod does not have yet.
	const stale = staleBindings(state, pod.folder, root, claimed);
	// Repointing decides against the whole new container; a scoped run cannot.
	if (stale.length) scoped = false;
	const carriedOver = new Set<string>();
	for (const path of stale) {
		const file = vault.getFileByPath(path);
		if (file && file.stat.mtime === state[path]?.local) carriedOver.add(path);
		delete state[path];
	}

	// --- gather both sides, keyed by vault path -------------------------------
	// Too big to move, on either side. Such a path is left out of the whole
	// decision below: not synced, but not read as a deletion either, so neither
	// copy is touched.
	const limit = Number(maxFileMB) > 0 ? Number(maxFileMB) * 1024 * 1024 : 0;
	const oversize = new Set<string>();
	const tooBig = (path: string, bytes: number, where: string) => {
		// Written as "not over" so an unknown size never blocks a sync.
		if (!limit || !(bytes > limit)) return false;
		if (!oversize.has(path)) {
			oversize.add(path);
			report.skipped.push(
				`${path} (${(bytes / 1024 / 1024).toFixed(1)} MB ${where}, over the ${maxFileMB} MB limit)`,
			);
		}
		return true;
	};

	const local = new Map<string, TFile>();
	for (const file of vault.getFiles()) {
		if (
			file.path.startsWith(prefix) &&
			!claimed(file.path) &&
			!isIgnored(file.path) &&
			!carriedOver.has(file.path) &&
			!CONFLICT_COPY.test(file.path) &&
			!tooBig(file.path, file.stat.size, 'in the vault')
		) {
			local.set(file.path, file);
		}
	}
	const known = Object.keys(state).filter(
		(p) => p.startsWith(prefix) && !claimed(p),
	);

	// A scoped run visits what moved in the vault since it last synced — an edit, a
	// new file, a deletion — read off the state, not off the event that woke it, so
	// one that failed offline is still there to try next time. Each is decided
	// against a listing of its own folder, which is all the per-path branches read.
	const dirty = scoped
		? [
				...[...local].filter(([p, f]) => state[p]?.local !== f.stat.mtime).map(([p]) => p),
				...known.filter((p) => !local.has(p)),
			]
		: [];
	const touched = scoped ? announced.filter((u) => u.startsWith(root)) : [];
	if (scoped && !dirty.length && !touched.length) return;

	// A folder that 404s in a scoped run does not exist on the pod yet: a new note
	// in it can be pushed (the PUT creates it). A synced note under one is left for
	// a full run, which can tell a folder deleted on the pod from a pod gone missing.
	const absent: string[] = [];
	const { resources, unreadable, canWrite } = scoped
		? await listFolders(
				fetcher,
				root,
				[...dirty.map((p) => state[p]?.url ?? urlFor(root, prefix, p)), ...touched].map(parentUrl),
				absent,
				// A folder this device has never synced is new, so all of it is.
				(url) => touched.includes(parentUrl(url.slice(0, -1))) &&
					!known.some((p) => state[p]?.url.startsWith(url)),
			)
		: await walk(fetcher, root);
	// An ACP server sends no WAC-Allow, so `undefined` means "the pod did not say".
	// Assume we may write and let the first 403 settle it, rather than refusing to
	// push against a pod that would have accepted it. A scoped run that did not list
	// the root goes by what the last full run found.
	const said = canWrite ?? (scoped && pod.access ? pod.access === 'write' : undefined);
	const writable = authenticated && said !== false;
	pod.access = writable ? 'write' : 'read';

	// A container we could not list says nothing about what it holds: a dropped
	// network mid-run, a 403 from an ACL someone tightened, or a 5xx all look like an
	// empty folder from here. Read as empty, every note synced from it would take the
	// "deleted on the pod" branch and be trashed. Everything under one is frozen for
	// the run instead — not pulled, pushed, trashed or deleted, and its state kept, so
	// the first run that can list it again picks up exactly where this one stopped.
	// The root itself failing freezes the whole folder.
	const frozenPrefixes = unreadable.map(
		({ url }) => prefix + decodeURIComponent(url.slice(root.length)),
	);
	const frozen = (path: string) => frozenPrefixes.some((p) => path.startsWith(p));
	const absentPrefixes = absent.map((url) => prefix + decodeURIComponent(url.slice(root.length)));

	const remote = new Map<string, { r: PodResource; kind: Kind }>();
	for (const r of resources) {
		const rel = decodeURIComponent(r.url.slice(root.length));
		const kind = classify(r, rel);
		// A note must end in .md or the vault will not see it as a note — and an
		// invisible note reads as "deleted locally" on the next sync. Attachments
		// keep their own name, which is what the embed link in a note points at.
		const path = `${prefix}${kind === 'raw' || rel.endsWith('.md') ? rel : `${rel}.md`}`;
		// This pod has a container of its own where another pod's folder sits. The
		// innermost folder owns it, and a resource dropped without a word would be
		// indistinguishable from one the pod never had.
		if (claimed(path)) {
			report.skipped.push(`${r.url} (${path} belongs to another pod's folder)`);
			continue;
		}
		// Ignored on the pod side too: "not part of the pod" has to mean the resource
		// is not pulled either, or an ignore rule would only ever be half a rule.
		if (isIgnored(path)) continue;
		if (tooBig(path, r.size, 'on pod')) continue;
		const clash = remote.get(path);
		if (clash) {
			report.skipped.push(`${r.url} (same name as ${clash.r.url})`);
			continue;
		}
		remote.set(path, { r, kind });
	}

	// Before anything below can change a file: what is here now is the starting point.
	// A failure costs the baseline only (retried next run); each overwrite or deletion
	// still stores its own bytes first. Notes only: attachments are most of the bytes,
	// rarely edited, and still stored the moment one is overwritten or deleted.
	if (hist) {
		for (const { path, message } of await hist.baseline(
			`${root}|${prefix}`,
			[...local.keys()].filter((p) => p.endsWith('.md')),
		)) {
			report.skipped.push(`${path} (history baseline: ${message})`);
		}
	}

	// A leftover of the old container that the new one does not have. It is a mirror
	// of a resource this folder no longer syncs, byte for byte as we wrote it, and
	// left on disk it would be read next run as a note the user wrote and pushed into
	// a pod it never came from. Trash rather than delete: recoverable is the right
	// answer for anything we remove on the user's behalf.
	const trashedPaths: string[] = [];
	for (const path of carriedOver) {
		const file =
			remote.has(path) || frozen(path) ? null : vault.getFileByPath(path);
		if (!file) continue;
		try {
			const before = (await hist?.keepLocal(path)) ?? null;
			await plugin.app.fileManager.trashFile(file);
			report.deletedLocal++;
			trashedPaths.push(path);
			await hist?.log(path, 'deleted-local', before, null);
		} catch (e) {
			report.skipped.push(`${path} (${(e as Error).message})`);
		}
	}

	// A renamed or unmounted folder makes every note look deleted at once. Refuse to
	// mirror that onto the pod — one wrong sync should not be able to empty it.
	// Counted within this pod's folder only: measured against every pod's state, a
	// wiped folder would stop tripping the guard as soon as other pods were added.
	//
	// An ignore rule added after a path was synced leaves history naming it, and that
	// entry is deliberately not filtered out here. With the path in neither map it
	// reaches the last branch below, which forgets it — the wanted outcome, and the
	// safe one, since the branch that deletes a pod copy needs the resource in
	// `remote` and an ignored path never is. Removing the rule later then rediscovers
	// both copies rather than acting on a record of them from before it existed.
	// A scoped run listed only some folders; counting every missing note keeps the
	// guard at least as strict as a full run's.
	const missingLocally = known.filter(
		(p) => (scoped || remote.has(p)) && !local.has(p) && !oversize.has(p),
	);
	const massDeletion =
		missingLocally.length > 3 && missingLocally.length > known.length / 2;

	// What an announcement names: the note itself, or for a folder everything directly
	// in it, on either side, and everything in a folder that is new there. A note's
	// `modified` has whole seconds, so one named twice within a second is read, not
	// trusted to look different.
	// Compared decoded: a URL worked out from a path escapes more than a pod's own does.
	const touchedUrls = new Set(touched.map(decodeURIComponent));
	const isTouched = (url: string) => touchedUrls.has(decodeURIComponent(url));
	const inTouchedFolder = (url: string) => isTouched(parentUrl(url));
	const named = new Set([...remote].filter(([, { r }]) => isTouched(r.url)).map(([p]) => p));
	const visited = scoped
		? [
				...dirty,
				...[...remote]
					.filter(([p, { r }]) => named.has(p) || inTouchedFolder(r.url) || !state[p])
					.map(([p]) => p)
					.filter((p) => !local.has(p) || state[p]),
				...known.filter((p) => {
					const url = state[p]?.url ?? '';
					return isTouched(url) || inTouchedFolder(url);
				}),
			]
		: [...remote.keys(), ...local.keys(), ...known];

	// --- decide per path ------------------------------------------------------
	const pushedPaths: string[] = [];
	const deletedPaths: string[] = [];
	let liveSilent = false;
	const isLive = async (path: string, url: string): Promise<boolean> => {
		// Joining, the server may not know it yet.
		if (plugin.live?.isLive(url)) {
			report.held.add(url);
			return true;
		}
		const server = plugin.settings.liveServer;
		if (!server || !authenticated || !path.endsWith('.md')) return false;
		// Asked once per run when it does not answer: each question waits for its timeout.
		const open = liveSilent ? null : await isOpenLive(server, fetcher, url);
		const prev = state[path];
		if (open === null) {
			liveSilent = true;
			// Without a record here the worst a sync does is add a conflict copy.
			if (!prev) return false;
			prev.held ??= new Date().toISOString();
			if (Date.now() - Date.parse(prev.held) >= HOLD_MS) return false;
			report.skipped.push(`${path} (the live typing server does not answer, held since ${prev.held})`);
		} else {
			if (prev) delete prev.held;
			if (!open) return false;
		}
		report.held.add(url);
		return true;
	};
	const syncPath = async (path: string) => {
		const entry = remote.get(path);
		const r = entry?.r;
		const f = local.get(path);
		const prev = state[path];
		const podChanged = !prev || prev.pod !== r?.modified || named.has(path);
		const localChanged = !prev || prev.local !== f?.stat.mtime;

		// Somebody is typing in it together with others: the live server has the text
		// that counts and saves it, and a file written under an open editor would be
		// typed into the session as an edit. Without a file here, only our deleting it
		// on the pod could disturb them.
		if (r && (f || (prev && pushDeletions)) && (podChanged || localChanged) && (await isLive(path, r.url))) return;

		if (entry && r && f) {

			// Gated on `authenticated`, not `writable`, and not on the resource's
			// kind: writing an existing resource — RDF or not — needs permission on
			// that resource, which a pod can grant without granting the container,
			// or without the container saying so at all. What we are wrapping never
			// decides this, only the pod's own answer does. The cost of being wrong
			// is one refused PUT, once per edit.
			//
			// Pulled out so the hash backstop below can fall into the same push as
			// an ordinary local-only edit, instead of a second copy of it.
			let attempts = 0;
			const pushLocalEdit = async () => {
				if (!prev) return;
				const wrapped =
					entry.kind === 'wrapped'
						? unwrapNonMarkdown(await vault.read(f))
						: null;
				if (!authenticated) {
					markUnpushable(state, path, r.url, f.stat.mtime, r.modified);
					report.skipped.push(`${path} (local edit, no credentials)`);
				} else if (entry.kind === 'wrapped' && !wrapped) {
					// Say what is actually wrong. Reporting this as refused access would
					// blame the pod for a note whose fenced source block was reshaped.
					markUnpushable(state, path, r.url, f.stat.mtime, r.modified);
					report.skipped.push(
						`${path} (local edit, fenced source block no longer parses)`,
					);
				} else {
					const out = await outgoing(vault, f, wrapped ?? undefined);
					if (out.hash === prev.hash) {
						// Only the file's time moved: copied, restored, synced by something else.
						state[path] = { ...prev, pod: r.modified, local: out.local };
						return;
					}
					// The version about to be replaced: kept, and named in the PUT, so an
					// edit landing on the pod since the listing is met rather than erased.
					const pod = await readPod(fetcher, prev.url, entry.kind);
					if (pod.hash && prev.hash && pod.hash !== prev.hash && attempts++ < 3) {
						await bothChanged();
						return;
					}
					const before = pod.bytes ? ((await hist?.keep(pod.bytes)) ?? null) : null;
					if (hist && !before) {
						throw new Error(`history: pod copy unreadable (${pod.status}), left as it is`);
					}
					const status = await push(
						fetcher,
						f,
						prev.url,
						state,
						out,
						pod.etag ? { 'if-match': pod.etag } : {},
					);
					if (status === 412 && attempts++ < 3) {
						await bothChanged();
						return;
					}
					if (status === 412) {
						// Left dirty on purpose: the next run tries again.
						report.skipped.push(`${path} (still changing on the pod, tried again next time)`);
					} else if (status === null) {
						pushedPaths.push(path);
						report.pushed++;
						await hist?.log(path, 'pushed', before, state[path]?.hash ?? null);
					} else {
						markUnpushable(state, path, prev.url, f.stat.mtime, r.modified);
						report.skipped.push(`${path} (local edit, PUT refused: ${status})`);
					}
				}
			};

			const bothChanged = async () => {
				const remote = await readRemote(fetcher, r, entry.kind);
				if (remote === null) {
					report.skipped.push(`${path} (no read access)`);
					return;
				}
				let local = f.stat.mtime;
				if (!(await matchesLocal(vault, f, remote.content))) {
					// What we add to present a resource — the fence, the read-only
					// property — is ours, not the pod's, so a change in it is not a
					// change to the resource. Compare what the pod actually holds and
					// refresh our own presentation in place when that is all that moved,
					// rather than announcing a conflict against ourselves.
					const mine = podText(entry.kind, await vault.read(f));
					const theirs =
						typeof remote.content === 'string'
							? podText(entry.kind, remote.content)
							: null;
					if (mine !== null && mine === theirs) {
						const before = (await hist?.keepLocal(path)) ?? null;
						local = await writeFile(vault, path, remote.content);
						await hist?.log(path, 'pulled', before, hist && (await sha256Hex(remote.content)));
					} else if (prev && prev.hash && prev.hash === remote.hash) {
						// The pod's bytes still hash to what we last synced, so despite
						// the real-looking byte difference above, the pod has not
						// actually moved — only `modified` looked new (a cached listing,
						// most often). What differs is our own edit, not a second one
						// from the pod, so push it rather than manufacturing a conflict
						// against our own last upload.
						await pushLocalEdit();
						return;
					} else {
						// Named after the pod revision, so repeated syncs refresh one copy
						// instead of breeding a new file every run.
						const copy = conflictPath(path, r.modified);
						// A copy left by an earlier run is overwritten too.
						await hist?.keepLocal(copy);
						const mineHash = (await hist?.keepLocal(path)) ?? null;
						await writeFile(vault, copy, remote.content);
						report.conflicts.push(path);
						await hist?.log(path, 'conflict', mineHash, hist && (await sha256Hex(remote.content)));
					}
				}
				// Mark each side as seen whether or not a copy was written. The note
				// keeps its local text, the pod keeps its own, and whichever the user
				// edits next wins normally.
				state[path] = {
					url: r.url,
					pod: r.modified,
					local,
					hash: remote.hash,
					share: prev?.share,
				};
			};

			if (podChanged && localChanged) {
				await bothChanged();
			} else if (podChanged) {
				await pull(vault, fetcher, entry, path, state, report, hist, prev.local);
			} else if (localChanged) {
				await pushLocalEdit();
			}
		} else if (entry && r && !f) {
			if (prev) {
				// Deleted locally since the last sync.
				if (!pushDeletions || !writable || massDeletion) {
					report.skipped.push(
						massDeletion
							? `${path} (many notes missing at once, pod left untouched)`
							: `${path} (deleted locally, kept on pod)`,
					);
				} else if (
					await (async () => {
						// The pod's bytes are saved before the DELETE is sent, or it is not sent.
						const before = (await hist?.keepPod(fetcher, r.url)) ?? null;
						const ok = (await fetcher(r.url, { method: 'DELETE' })).ok;
						if (ok) await hist?.log(path, 'deleted-pod', before, null);
						return ok;
					})()
				) {
					delete state[path];
					report.deletedRemote++;
					deletedPaths.push(path);
				} else {
					// Keep the state entry: dropping it would make the next run read
					// the surviving pod copy as new and pull the note back silently.
					report.skipped.push(`${path} (deleted locally, pod refused)`);
				}
			} else {
				await pull(vault, fetcher, entry, path, state, report, hist, vault.getFileByPath(path)?.stat.mtime);
			}
		} else if (!entry && f) {
			if (prev) {
				// Deleted on the pod since the last sync — recoverable from trash.
				const before = (await hist?.keepLocal(path)) ?? null;
				await plugin.app.fileManager.trashFile(f);
				delete state[path];
				report.deletedLocal++;
				trashedPaths.push(path);
				await hist?.log(path, 'deleted-local', before, null);
			} else if (!writable) {
				report.skipped.push(
					`${path} (new note, ${authenticated ? 'no write access per pod root' : 'no credentials'})`,
				);
			} else {
				const url = urlFor(root, prefix, path);
				const status = await push(fetcher, f, url, state, await outgoing(vault, f), {
					'if-none-match': '*',
				});
				if (status === 412) {
					report.skipped.push(`${path} (appeared on the pod during this sync, compared next time)`);
				} else if (status === null) {
					pushedPaths.push(path);
					report.pushed++;
					await hist?.log(path, 'pushed', null, state[path]?.hash ?? null);
				} else {
					report.skipped.push(`${path} (new note, PUT refused: ${status})`);
				}
			}
		} else {
			delete state[path];
		}
	};

	// A path can fail on its own: the vault refuses a name the pod is perfectly happy
	// with (`:` and `?` are ordinary in a URL and illegal in an Obsidian file name), a
	// file moves under us, a write fails. Uncaught, one of those used to end the pod
	// here — every path after it left unpulled, unpushed and unmentioned, with only
	// the folder named in the summary. Iteration order is stable, so it stayed lost on
	// every later run too. Nothing is recorded for the path, so the next run tries it
	// again rather than reading it as synced.
	for (const path of new Set(visited)) {
		if (oversize.has(path) || frozen(path)) continue;
		if (state[path] && absentPrefixes.some((a) => path.startsWith(a))) {
			report.skipped.push(`${path} (its folder is not on the pod, left for a full sync)`);
			continue;
		}
		try {
			await syncPath(path);
		} catch (e) {
			report.skipped.push(`${path} (${(e as Error).message})`);
		}
	}
	await pruneEmptyFolders(plugin, trashedPaths, prefix, report);

	// Only notes pushed from here: a property that arrived in a pull was set by
	// whoever could edit the note, and Write must not grant access (see share.ts).
	// Settings saved before `members` existed lack it; this must not cost the pod.
	// Hand-written lines last, so they win over a roster nick of the same name.
	const members = parseMembers([...(plugin.settings.team ?? []), ...(plugin.settings.members ?? [])]);
	for (const path of pushedPaths) {
		const entry = state[path];
		const file = vault.getFileByPath(path);
		if (!entry || !file || !path.endsWith('.md')) continue;
		try {
			const wanted = wantedAccess(await vault.read(file), members);
			if (typeof wanted === 'string') {
				report.skipped.push(`${path} (sharing not applied: ${wanted})`);
				continue;
			}
			const target = sharedTarget(path, entry.url);
			const { record, skip } = await applySharing(fetcher, target, wanted, entry.share);
			if (record) entry.share = record.key || record.etag ? record : undefined;
			if (skip) report.skipped.push(`${path} (${skip})`);
		} catch (e) {
			report.skipped.push(`${path} (sharing not applied: ${(e as Error).message})`);
		}
	}

	// Pushed resources have a new server timestamp; refresh it so the next run
	// does not read them back as remote changes. `local` and `hash` are left
	// alone — `push` already recorded them from the mtime and bytes it actually
	// sent, and re-reading `file.stat.mtime` here would pick up an edit that
	// landed after the PUT and mark it synced without ever pushing it.
	//
	// The log goes first, so its own push is refreshed with the rest — left as it
	// was, the next run would read our own log as changed on the pod and pull it.
	const logged = plugin.settings.syncLog && writable
		? await appendLog(plugin, fetcher, root, prefix, pushedPaths, deletedPaths, report)
		: null;
	// Only the folders written to: their listings carry the same timestamps a walk
	// of the whole pod would, without listing every other folder a second time.
	const refreshed = logged ? [...pushedPaths, logged] : pushedPaths;
	if (refreshed.length) {
		const folders = [...new Set(refreshed.map((p) => parentUrl(state[p]?.url ?? '')))];
		const fresh = new Map<string, PodResource>();
		for (const listing of await listAll(fetcher, folders)) {
			if (listing.status === 'fulfilled') {
				for (const r of listing.value.children) fresh.set(r.url, r);
			}
		}
		for (const path of refreshed) {
			const entry = state[path];
			if (entry) entry.pod = fresh.get(entry.url)?.modified ?? '';
		}
	}

	for (const { url, reason } of unreadable) {
		report.skipped.push(
			`${url} (listing failed: ${reason}, local copies left as they are)`,
		);
	}
}

/**
 * Appends this run's pushes and deletions to `<folder>/_sync-log/<writer>.md` and
 * uploads it, so a team without git can still see who changed what. Returns the
 * log's vault path once it is on the pod, else null — and never throws: the notes
 * themselves are already synced, and a failed log must not cost the run.
 *
 * One file per writer, so two people never write the same resource. The log is not
 * logged, and is not counted: it is ours, not a note the user sent.
 */
async function appendLog(
	plugin: SolidSyncPlugin,
	fetcher: Fetcher,
	root: string,
	prefix: string,
	pushed: string[],
	deleted: string[],
	report: Report,
): Promise<string | null> {
	const ownLog = (p: string) => p.startsWith(prefix + LOG_DIR + '/');
	const at = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
	const lines = [
		...pushed.filter((p) => !ownLog(p)).map((p) => `- ${at} pushed ${p.slice(prefix.length)}`),
		...deleted.map((p) => `- ${at} deleted ${p.slice(prefix.length)}`),
	];
	if (!lines.length) return null;
	const label = `${prefix}${LOG_DIR}`;
	try {
		if (!fetcher.webId) throw new Error('the login token does not name a WebID');
		const url = new URL(fetcher.webId);
		const writer = (decodeURIComponent(url.pathname.split('/')[1] ?? '') || url.hostname)
			.replace(/[\\/:*?"<>|]/g, '_');
		const path = `${label}/${writer}.md`;
		const vault = plugin.app.vault;
		const podUrl = root + `${LOG_DIR}/${encodeURIComponent(writer)}.md`;
		// Added to the pod's copy, not to ours: another of the same person's devices
		// writes this file too, and its lines are how others hear of its edits.
		for (let attempt = 0; ; attempt++) {
			const pod = await readPod(fetcher, podUrl, 'note');
			if (!pod.bytes && pod.status !== 404) throw new Error(`pod copy unreadable (${pod.status})`);
			const old = pod.bytes ? new TextDecoder().decode(pod.bytes) : '';
			await writeFile(vault, path, old + (old && !old.endsWith('\n') ? '\n' : '') + lines.join('\n') + '\n');
			const written = vault.getFileByPath(path);
			if (!written) throw new Error('not in the vault index yet');
			const status = await push(
				fetcher,
				written,
				podUrl,
				plugin.state,
				await outgoing(vault, written),
				pod.etag ? { 'if-match': pod.etag } : pod.bytes ? {} : { 'if-none-match': '*' },
			);
			if (status === null) break;
			if (status !== 412 || attempt === 3) throw new Error(`PUT refused: ${status}`);
		}
		return path;
	} catch (e) {
		report.skipped.push(`${label} (sync log: ${(e as Error).message})`);
		return null;
	}
}

/** Where a new vault path goes on the pod. */
export function urlFor(root: string, prefix: string, path: string): string {
	// Per segment, not `encodeURI`: that leaves `,` `;` `&` `=` `+` `$` `@`
	// raw, the server escapes them, and the DPoP proof signed over the raw
	// URL stops matching — a 401 that reads as "no write access".
	return root + path.slice(prefix.length).split('/').map(encodeURIComponent).join('/');
}

/**
 * The vault folders this run emptied by trashing notes, trashed in turn: a folder
 * deleted whole on the pod otherwise stays behind as an empty husk. Only ancestors of
 * a trashed note, and never the pod folder itself — an empty folder the user made is
 * theirs. Emptiness is read from the disk, which sees dotfiles the index does not.
 */
async function pruneEmptyFolders(
	plugin: SolidSyncPlugin,
	trashed: string[],
	prefix: string,
	report: Report,
): Promise<void> {
	const parent = (p: string) => p.slice(0, Math.max(p.lastIndexOf('/'), 0));
	const folders = new Set<string>();
	for (const path of trashed) {
		for (let d = parent(path); d && `${d}/`.length > prefix.length; d = parent(d)) folders.add(d);
	}
	// Deepest first, so a parent is judged after its emptied children are gone.
	for (const d of [...folders].sort((a, b) => b.length - a.length)) {
		try {
			const folder = plugin.app.vault.getFolderByPath(d);
			if (!folder) continue;
			const { files, folders: subfolders } = await plugin.app.vault.adapter.list(d);
			if (files.length || subfolders.length) continue;
			await plugin.app.fileManager.trashFile(folder);
			report.deletedLocal++;
		} catch (e) {
			report.skipped.push(`${d}/ (empty folder left: ${(e as Error).message})`);
		}
	}
}

/** The folder a note is in; a folder's own URL gives itself. */
export function parentUrl(url: string): string {
	return url.slice(0, url.lastIndexOf('/') + 1);
}

/**
 * What `walk` returns, from the named folders alone: the resources directly in
 * each, the ones that could not be listed, and `canWrite` if the root was among
 * them. A 404 goes to `absent` rather than `unreadable`. A folder in one of them that
 * `isNew` says yes to is walked whole.
 */
async function listFolders(
	fetcher: Fetcher,
	root: string,
	urls: string[],
	absent: string[],
	isNew: (folder: string) => boolean,
): Promise<Awaited<ReturnType<typeof walk>>> {
	const folders = [...new Set(urls)];
	const resources: PodResource[] = [];
	const unreadable: { url: string; reason: string }[] = [];
	let canWrite: boolean | undefined;
	const fresh: string[] = [];
	(await listAll(fetcher, folders)).forEach((listing, i) => {
		const url = folders[i] as string;
		if (listing.status === 'rejected') {
			const { status, message } = listing.reason as Error & { status?: number };
			if (status === 404 && url !== root) absent.push(url);
			else unreadable.push({ url, reason: status ? String(status) : `network error: ${message}` });
			return;
		}
		if (url === root) canWrite = listing.value.canWrite;
		resources.push(...listing.value.children.filter((c) => !c.isContainer));
		fresh.push(...listing.value.children.filter((c) => c.isContainer && isNew(c.url)).map((c) => c.url));
	});
	for (const url of fresh) {
		if (folders.includes(url)) continue;
		const inside = await walk(fetcher, url);
		resources.push(...inside.resources);
		unreadable.push(...inside.unreadable);
	}
	return { resources, unreadable, canWrite };
}

/**
 * Records a local edit we were not allowed to send, marking both sides seen so the
 * note keeps the user's text and the skip is reported once rather than in every
 * summary from here on. Nothing here is permanent: `local` catches up to the
 * current mtime, so the next *edit* tries again — the pod's answer is never cached
 * past the one attempt it was given for.
 */
function markUnpushable(
	state: SyncState,
	path: string,
	url: string,
	local: number,
	pod: string,
) {
	state[path] = { url, pod, local, share: state[path]?.share };
}

/**
 * A container can be listable while its members are not, so an unreadable
 * resource is normal on someone else's pod — report it and carry on.
 *
 * `hash` is taken over the raw bytes/text as they came back, before any of our
 * own presentation (fence, read-only property) is added — the same
 * representation `push` hashes on its way out, so the two are comparable.
 */
async function readRemote(
	fetcher: Fetcher,
	r: PodResource,
	kind: Kind,
): Promise<{ content: string | ArrayBuffer; hash: string } | null> {
	const res = await fetcher(r.url, { headers: NO_CACHE });
	if (!res.ok) return null;
	if (kind === 'raw') {
		const buf = await res.arrayBuffer();
		return { content: buf, hash: await sha256Hex(buf) };
	}
	const body = await res.text();
	const hash = await sha256Hex(body);
	// This resource's own WAC-Allow, not the container's: sharing one resource out
	// of a container you may not write is ordinary Solid, so the answer that
	// belongs in the note is the one that came back with the note's own bytes.
	const canWrite = canWriteFrom(res.headers);
	if (kind !== 'note') return { content: wrapNonMarkdown(r, body, canWrite), hash };
	return { content: canWrite === false ? markReadOnly(body) : body, hash };
}

async function pull(
	vault: Vault,
	fetcher: Fetcher,
	{ r, kind }: { r: PodResource; kind: Kind },
	path: string,
	state: SyncState,
	report: Report,
	hist: History | null,
	/** The mtime the decision to pull was made on; undefined for no file. */
	expected: number | undefined,
) {
	const remote = await readRemote(fetcher, r, kind);
	if (remote === null) {
		report.skipped.push(`${r.url} (no read access)`);
		return;
	}
	const prev = state[path];
	if (prev && prev.pod === r.modified && prev.hash === remote.hash) return;
	// Written to while the pod's copy was downloading: the next run compares both.
	if (vault.getFileByPath(path)?.stat.mtime !== expected) {
		report.skipped.push(`${path} (edited during this sync, compared next time)`);
		return;
	}
	const before = (await hist?.keepLocal(path)) ?? null;
	state[path] = {
		url: r.url,
		pod: r.modified,
		local: await writeFile(vault, path, remote.content),
		hash: remote.hash,
		share: state[path]?.share,
	};
	report.pulled++;
	await hist?.log(path, 'pulled', before, hist && (await sha256Hex(remote.content)));
}

/**
 * Writes one file to the pod. Returns null on success, or the status the pod refused
 * it with — rather than throwing, and rather than a bare false: a 403 on one folder's
 * ACL and a 401 on a mangled URL are different fixes, and the user sees only this.
 * Not thrown because a read-only pod refuses every write, and one refusal must not
 * abandon the rest of the run — the remaining files, and every pod after this one.
 */
async function push(
	fetcher: Fetcher,
	file: TFile,
	url: string,
	state: SyncState,
	{ body, type, local, hash }: Outgoing,
	/** What must still be true on the pod for the write to go through; 412 if not. */
	condition: Record<string, string>,
): Promise<number | null> {
	const res = await fetcher(url, {
		method: 'PUT',
		headers: { 'content-type': type, ...condition },
		body,
	});
	if (!res.ok) return res.status;
	state[file.path] = { url, pod: '', local, hash, share: state[file.path]?.share };
	return null;
}

interface Outgoing {
	body: string | ArrayBuffer;
	type: string;
	/** The file's mtime, from before its content was read. */
	local: number;
	hash: string;
}

/**
 * What a push of this file sends. `wrapped` is the already-unwrapped body of a fenced
 * note: what is on disk is our frontmatter and fence, not the pod bytes, so the caller
 * takes those off first and hands over what the resource itself holds — along with the
 * content type the fence recorded, which beats what `mimeOf` guesses from a path that
 * always ends in `.md`.
 */
async function outgoing(
	vault: Vault,
	file: TFile,
	wrapped?: { body: string; contentType: string },
): Promise<Outgoing> {
	let type = mimeOf(file.path);
	let body: string | ArrayBuffer;
	// Taken before the body is read: `vault.read`/`readBinary` can straddle an
	// edit landing mid-upload, and `file.stat` is Obsidian's live object — read
	// after the PUT, it would already show that edit and mark it synced without
	// ever having sent it.
	const local = file.stat.mtime;
	if (wrapped) {
		// `unknown` is what the wrapper writes when the pod never declared a type,
		// and it is not a media type — sending it back would be a malformed header.
		// The `.md` the path ends in is our own invention, so text/plain over it.
		type =
			wrapped.contentType && wrapped.contentType !== 'unknown'
				? wrapped.contentType
				: 'text/plain';
		body = wrapped.body;
	} else if (type === 'text/markdown') {
		// Access granted since the note was marked: send the note, not our label.
		// ponytail: the local copy keeps the stale label until the pod side next
		// moves and the note is pulled. Rewrite it here if that ever grates.
		body = stripReadOnly(await vault.read(file));
	} else {
		body = await vault.readBinary(file);
	}
	return { body, type, local, hash: await sha256Hex(body) };
}

/**
 * The pod's current copy: its bytes, the version to name in a conditional write, and
 * its hash taken the way `readRemote` takes it, so the two compare. `bytes` is null
 * when it could not be read, and `status` says why.
 */
async function readPod(
	fetcher: Fetcher,
	url: string,
	kind: Kind,
): Promise<{ bytes: ArrayBuffer | null; etag: string | null; hash: string | null; status: number }> {
	const res = await fetcher(url, { headers: NO_CACHE });
	if (!res.ok) return { bytes: null, etag: null, hash: null, status: res.status };
	const bytes = await res.arrayBuffer();
	const etag = res.headers.get('etag');
	return {
		bytes,
		// A weak one (a proxy that compresses) never matches in `If-Match`.
		etag: etag?.startsWith('W/') ? null : etag,
		hash: await sha256Hex(kind === 'raw' ? bytes : new TextDecoder().decode(bytes)),
		status: res.status,
	};
}

function summarize(report: Report, authenticated: boolean): string {
	const parts = [`${report.pulled} pulled`, `${report.pushed} pushed`];
	if (report.deletedLocal) parts.push(`${report.deletedLocal} trashed locally`);
	if (report.deletedRemote) parts.push(`${report.deletedRemote} deleted on pod`);
	if (report.conflicts.length) {
		parts.push(`${report.conflicts.length} conflicts`);
		new Notice(
			`Solid sync conflicts (pod copy saved beside your note):\n${report.conflicts.join('\n')}`,
			10000,
		);
	}
	if (report.skipped.length) parts.push(`${report.skipped.length} skipped`);
	if (report.ignored) parts.push(`${report.ignored} ignored`);
	if (!authenticated) parts.push('read-only (no credentials)');
	return parts.join(', ');
}
