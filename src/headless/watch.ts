/** Being told about changes: in a folder here, and on a pod. */
import fs from 'node:fs';
import path from 'node:path';
import type { Fetcher } from '../solid';
import { foldersUnder } from './obsidian';

/**
 * Calls `onChange` with the vault path of whatever moved. One watcher per folder:
 * Node's own recursive watch misses files put in a folder made moments before.
 */
export function watchFolder(root: string, onChange: (path: string) => void): () => void {
	const watchers = new Map<string, fs.FSWatcher>();
	const rescan = () => {
		const folders = new Set(foldersUnder(root));
		for (const [dir, w] of watchers) {
			if (folders.has(dir)) continue;
			w.close();
			watchers.delete(dir);
		}
		for (const dir of folders) {
			if (watchers.has(dir)) continue;
			try {
				const w = fs.watch(path.join(root, dir), (event, name) => {
					if (!name || name.startsWith('.')) return;
					onChange(dir ? `${dir}/${name}` : name);
					// Something appeared or went: it may be a folder.
					if (event === 'rename') rescan();
				});
				w.on('error', () => {
					w.close();
					watchers.delete(dir);
				});
				watchers.set(dir, w);
				// Written before the watcher was in place.
				if (dir) onChange(dir);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
			}
		}
	};
	rescan();
	return () => {
		for (const w of watchers.values()) w.close();
	};
}

const CHANNEL = 'http://www.w3.org/ns/solid/notifications#WebSocketChannel2023';
/** The pod forgets a subscription after this, so one left behind by a crash goes too. */
const LIFETIME_MS = 60 * 60_000;
const RENEW_MS = 50 * 60_000;
const STAGGER_MS = 50;
const RETRY_MS = [1_000, 5_000, 30_000, 120_000, 300_000];

interface Subscription {
	socket?: WebSocket;
	timer?: ReturnType<typeof setTimeout>;
	failures: number;
}

/**
 * Subscriptions to notes and folders on pods. A folder tells of notes created or
 * deleted in it, never of edits; an edit is told only to whoever watches that note.
 */
export class PodWatcher {
	private subscriptions = new Map<string, Subscription>();
	private services = new Map<string, Promise<string>>();

	constructor(
		private fetcher: () => Promise<Fetcher>,
		/** A watched URL changed, or was out of sight for a while and may have. */
		private onChange: (urls: string[]) => void,
	) {}

	/** How many are connected now. */
	get open(): number {
		return [...this.subscriptions.values()].filter((s) => s.socket?.readyState === WebSocket.OPEN).length;
	}

	/** Watches exactly these; `roots` maps each to its pod. */
	set(topics: Map<string, string>) {
		for (const topic of this.subscriptions.keys()) if (!topics.has(topic)) this.drop(topic);
		let wait = 0;
		for (const [topic, root] of topics) {
			if (this.subscriptions.has(topic)) continue;
			const sub: Subscription = { failures: 0 };
			this.subscriptions.set(topic, sub);
			// Not all at once: the first call names dozens, and it is someone's small server.
			sub.timer = setTimeout(() => void this.connect(topic, root, sub, false), wait);
			wait += STAGGER_MS;
		}
	}

	close() {
		for (const topic of [...this.subscriptions.keys()]) this.drop(topic);
	}

	private drop(topic: string) {
		const sub = this.subscriptions.get(topic);
		this.subscriptions.delete(topic);
		clearTimeout(sub?.timer);
		sub?.socket?.close();
	}

	/** `missed`: it was connected before, so something may have changed unseen. */
	private async connect(topic: string, root: string, sub: Subscription, missed: boolean) {
		const current = () => this.subscriptions.get(topic) === sub;
		const again = (wasOpen: boolean) => {
			if (!current()) return;
			const wait = RETRY_MS[Math.min(sub.failures++, RETRY_MS.length - 1)] ?? 0;
			clearTimeout(sub.timer);
			sub.timer = setTimeout(() => void this.connect(topic, root, sub, missed || wasOpen), wait);
		};
		try {
			const service = await this.serviceFor(root);
			const fetcher = await this.fetcher();
			const res = await fetcher(service, {
				method: 'POST',
				headers: { 'content-type': 'application/ld+json' },
				body: JSON.stringify({
					'@context': ['https://www.w3.org/ns/solid/notification/v1'],
					type: CHANNEL,
					topic,
					endAt: new Date(Date.now() + LIFETIME_MS).toISOString(),
				}),
			});
			if (!res.ok) throw new Error(`subscription refused: ${res.status}`);
			const { receiveFrom } = (await res.json()) as { receiveFrom: string };
			if (!current()) return;
			const old = sub.socket;
			const socket = new WebSocket(receiveFrom);
			let opened = false;
			socket.onopen = () => {
				if (!current()) return socket.close();
				opened = true;
				sub.failures = 0;
				sub.socket = socket;
				// The one it replaces is closed only now, so nothing falls between them.
				old?.close();
				sub.timer = setTimeout(() => void this.connect(topic, root, sub, false), RENEW_MS);
				if (missed) this.onChange([topic]);
			};
			socket.onmessage = ({ data }) => {
				const event = JSON.parse(String(data)) as { type: string | string[]; object: string };
				const types = [event.type].flat();
				// A folder also says that it was itself touched, which names nothing.
				if (!topic.endsWith('/')) this.onChange([topic]);
				else if (types.some((t) => /(Add|Remove)$/.test(t))) {
					this.onChange([event.object.endsWith('/') ? topic : event.object]);
				}
			};
			socket.onclose = () => {
				// Not the one in use: replaced by a newer one.
				if (opened ? sub.socket === socket : sub.socket === old) again(opened);
			};
		} catch {
			// The pod is away, or no longer lets this be read. Either way: later.
			again(false);
		}
	}

	private serviceFor(root: string): Promise<string> {
		let found = this.services.get(root);
		if (!found) {
			found = this.discover(root);
			// A pod that was away is asked again.
			found.catch(() => this.services.delete(root));
			this.services.set(root, found);
		}
		return found;
	}

	/** Where a pod takes subscriptions, from its storage description. */
	private async discover(root: string): Promise<string> {
		const fetcher = await this.fetcher();
		const head = await fetcher(root, { method: 'HEAD' });
		const link = /<([^>]+)>\s*;\s*rel="[^"]*#storageDescription"/.exec(head.headers.get('link') ?? '');
		if (!link?.[1]) throw new Error('no storage description');
		const res = await fetcher(new URL(link[1], root).href, { headers: { accept: 'application/ld+json' } });
		if (!res.ok) throw new Error(`storage description: ${res.status}`);
		const nodes = [await res.json()].flat() as Record<string, unknown>[];
		const service = nodes.find((n) => JSON.stringify(n['http://www.w3.org/ns/solid/notifications#channelType'] ?? '').includes(CHANNEL));
		if (typeof service?.['@id'] !== 'string') throw new Error('the pod offers no WebSocket notifications');
		return service['@id'];
	}
}
