// Everything the server asks of a pod: which addresses it may touch, who is let in,
// reading, saving and hearing about changes.

const TEXT_NAME = /\.(md|markdown|txt)$/i;
const TEXT_TYPE = /^text\/(markdown|plain|x-markdown)\b/i;

/** Thrown with a `reason` the client reads: only `permission-denied` is final. */
export const refuse = (reason = 'permission-denied') => Object.assign(new Error(), { reason });

export const podPrefixes = (list) => list.split(/\s+/).filter(Boolean).map((p) => new URL(p.endsWith('/') ? p : `${p}/`).href);

const decode = (s) => {
	try {
		return decodeURIComponent(s);
	} catch {
		return '';
	}
};

/** The guard against being pointed at other people's or internal servers: runs before any request. */
export function allowedNote(name, prefixes) {
	let url;
	try {
		url = new URL(name);
	} catch {
		return false;
	}
	return (
		// only the canonical spelling: no dot segments, and one session per note
		url.href === name &&
		// a pod answers to `a,b.md` and `a%2Cb.md` alike
		url.pathname.split('/').every((s) => encodeURIComponent(decode(s)) === s) &&
		/^https?:$/.test(url.protocol) &&
		!url.username && !url.password && !url.search && !url.hash &&
		!/%2f|%5c|%2e/i.test(url.pathname) &&
		TEXT_NAME.test(url.pathname) &&
		prefixes.some((p) => name.startsWith(p))
	);
}

/**
 * Hands the person's one-use HEAD proof to the pod and lets its access list answer.
 * The ticket never reaches a log: every failure is replaced by a bare refusal.
 */
export async function admit(ticket, note, prefixes) {
	if (!allowedNote(note, prefixes)) throw refuse();
	let res;
	try {
		const { token, dpop } = JSON.parse(ticket);
		res = await fetch(note, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { authorization: `DPoP ${token}`, dpop } });
	} catch (error) {
		throw refuse(error?.name === 'TimeoutError' || error?.cause ? 'unavailable' : 'permission-denied');
	}
	if (res.status >= 500 || res.status === 429) throw refuse('unavailable');
	const modes = /user\s*=\s*"([^"]*)"/i.exec(res.headers.get('wac-allow') ?? '')?.[1].split(/\s+/) ?? [];
	if (!res.ok || !modes.includes('read') || !TEXT_TYPE.test(res.headers.get('content-type') ?? '')) throw refuse();
	return { write: modes.includes('write') };
}

async function readCapped(res, max) {
	const chunks = [];
	let size = 0;
	for await (const chunk of res.body ?? []) {
		size += chunk.length;
		if (size > max) throw refuse('too large');
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

/** The note as it is now, or null when the pod says it is gone. */
export async function readNote(me, url, max) {
	const res = await me.fetch(url, { headers: { accept: 'text/markdown, text/plain', 'cache-control': 'no-cache' } });
	if (res.status === 404 || res.status === 410) return null;
	if (!res.ok || !TEXT_TYPE.test(res.headers.get('content-type') ?? '')) throw new Error(`read ${res.status}`);
	// The editor works in LF without a byte order mark; both are put back on save.
	let text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readCapped(res, max));
	const bom = text.startsWith('\uFEFF');
	if (bom) text = text.slice(1);
	const crlf = text.includes('\r\n');
	return { text: text.replace(/\r\n/g, '\n'), bom, crlf, etag: res.headers.get('etag'), type: res.headers.get('content-type') };
}

/** Replaces exactly the version `etag`. False when the pod holds another one. */
export async function writeNote(me, url, { text, bom, crlf, etag, type }) {
	if (!etag) throw new Error('the pod gave no ETag, so a save could overwrite another change');
	const body = (bom ? '\uFEFF' : '') + (crlf ? text.replace(/\n/g, '\r\n') : text);
	const res = await me.fetch(url, { method: 'PUT', headers: { 'content-type': type, 'if-match': etag }, body });
	if (res.status === 412) return false;
	if (!res.ok) throw new Error(`save ${res.status}`);
	return true;
}

export async function etagOf(me, url) {
	const res = await me.fetch(url, { method: 'HEAD', headers: { accept: 'text/markdown, text/plain', 'cache-control': 'no-cache' } });
	if (res.status === 404 || res.status === 410) return null;
	if (!res.ok) throw new Error(`head ${res.status}`);
	return res.headers.get('etag');
}

// Addresses the pod hands back are followed only on the note's own server.
const sameServer = (url, note) => new URL(url).host === new URL(note).host;

async function notificationService(me, note) {
	const head = await me.fetch(note, { method: 'HEAD' });
	const description = /<([^>]*)>\s*;\s*rel="http:\/\/www\.w3\.org\/ns\/solid\/terms#storageDescription"/.exec(head.headers.get('link') ?? '')?.[1];
	if (!description || !sameServer(description, note)) throw new Error('no storage description');
	const graph = await (await me.fetch(description, { headers: { accept: 'application/ld+json' } })).json();
	const service = graph.find((node) =>
		node['http://www.w3.org/ns/solid/notifications#channelType']?.some((t) => t['@id'] === 'http://www.w3.org/ns/solid/notifications#WebSocketChannel2023'),
	)?.['@id'];
	if (!service || !sameServer(service, note)) throw new Error('no WebSocket notifications');
	return service;
}

/** Calls `changed` whenever the pod announces the note, resubscribing with backoff. Returns a stop function. */
export function watchNote(me, note, changed, retryMs) {
	let socket;
	let timer;
	let stopped = false;
	let wait = retryMs;
	const again = () => {
		if (stopped) return;
		timer = setTimeout(subscribe, wait);
		wait = Math.min(wait * 2, retryMs * 60);
	};
	const subscribe = async () => {
		try {
			const res = await me.fetch(await notificationService(me, note), {
				method: 'POST',
				headers: { 'content-type': 'application/ld+json' },
				body: JSON.stringify({
					'@context': ['https://www.w3.org/ns/solid/notification/v1'],
					type: 'http://www.w3.org/ns/solid/notifications#WebSocketChannel2023',
					topic: note,
				}),
			});
			const { receiveFrom } = await res.json();
			if (stopped || !sameServer(receiveFrom, note)) return;
			socket = new WebSocket(receiveFrom);
			// Anything written while no subscription was up is caught by reading once.
			socket.onopen = () => {
				wait = retryMs;
				changed();
			};
			socket.onmessage = changed;
			socket.onclose = again;
		} catch {
			// A note deleted before the subscription was up cannot be subscribed to.
			changed();
			again();
		}
	};
	void subscribe();
	return () => {
		stopped = true;
		clearTimeout(timer);
		socket?.close();
	};
}
