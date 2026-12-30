// Live co-typing beside a Solid pod. Only this server loads a note into a session and
// only it writes the note back, so no two parties ever insert the same text.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Server } from '@hocuspocus/server';
import * as Y from 'yjs';
import { login } from './login.js';
import { mergeOutside } from './merge.js';
import { admit, allowedNote, etagOf, podPrefixes, readNote, refuse, watchNote, writeNote } from './pod.js';

export function settings(env) {
	const need = (name) => {
		if (!env[name]) throw new Error(`${name} is not set`);
		return env[name];
	};
	const ms = (name, fallback) => Number(env[name] ?? fallback);
	return {
		port: ms('PORT', 8790),
		host: env.HOST ?? '127.0.0.1',
		dataDir: need('DATA_DIR'),
		issuer: need('ISSUER'),
		clientId: need('CLIENT_ID'),
		clientSecret: env.CLIENT_SECRET_FILE ? readFileSync(env.CLIENT_SECRET_FILE, 'utf8').trim() : need('CLIENT_SECRET'),
		pods: podPrefixes(need('ALLOWED_PODS')),
		maxBytes: ms('MAX_NOTE_BYTES', 1024 * 1024),
		saveMs: ms('SAVE_DEBOUNCE_MS', 2000),
		saveMaxMs: ms('SAVE_MAX_WAIT_MS', 10_000),
		recheckMs: ms('RECHECK_MS', 300_000),
		answerMs: ms('RECHECK_ANSWER_MS', 60_000),
		pollMs: ms('POLL_MS', 60_000),
		vanishedMs: ms('VANISHED_MS', 600_000),
		idleMs: ms('IDLE_TIMEOUT_MS', 60_000),
		retryMs: ms('RETRY_MS', 1000),
	};
}

export async function start(config) {
	mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
	const me = await login(config.issuer, config.clientId, config.clientSecret);
	const notes = new Map();
	const vanished = new Map();
	// Notes a stopped process left unsaved, until they are loaded again.
	const owed = new Set();
	let stopping = false;

	const file = (url) => join(config.dataDir, `${createHash('sha256').update(url).digest('hex')}.json`);
	const stored = (path) => {
		try {
			return JSON.parse(readFileSync(path, 'utf8'));
		} catch (error) {
			if (error.code === 'ENOENT') return null;
			throw error;
		}
	};

	// Synchronous, so the state is on disk before the change is acknowledged or sent on.
	function persist(note, doc = note.doc) {
		const { url, base, sent, etag, bom, crlf, type, deleted, clashes } = note;
		const state = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
		const clients = [...new Set([...note.clients.values()])];
		const path = file(url);
		writeFileSync(`${path}.tmp`, JSON.stringify({ url, base, sent, etag, bom, crlf, type, deleted, clashes, clients, state }), { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
	}

	const text = (note) => note.doc.getText('content').toString();
	const dirty = (note) => !note.deleted && text(note) !== note.base;
	const tell = (note, message) => note.doc.broadcastStateless(JSON.stringify(message));
	// One read or save at a time per note.
	const queued = (note, task) => (note.queue = note.queue.then(task, task));

	function setDeleted(note) {
		if (note.deleted) return;
		note.deleted = true;
		persist(note);
		tell(note, { type: 'deleted' });
	}

	function deliverClashes(note) {
		const writers = note.doc.getConnections().filter((c) => !c.readOnly);
		if (!writers.length || !note.clashes.length) return;
		for (const lost of note.clashes) for (const c of writers) c.sendStateless(JSON.stringify({ type: 'clash', text: lost }));
		note.clashes = [];
		persist(note);
	}

	function take(note, remote) {
		note.deleted = false;
		const { text: theirs, ...meta } = remote;
		// Our own save whose answer never arrived is not an outside edit: merging it
		// would type it all a second time.
		// shortcut: an outside edit landing on top of such a save is still merged
		// against the older base, record the pod's version per save if that happens.
		if (theirs === note.base || theirs === note.sent || theirs === text(note)) return Object.assign(note, meta, { base: theirs });
		// Merged into a copy and stored before the live document sees it: a kill in
		// between then re-reads the same state and cannot apply the edit twice.
		const copy = new Y.Doc();
		Y.applyUpdate(copy, Y.encodeStateAsUpdate(note.doc));
		const lost = mergeOutside(copy.getText('content'), note.base, theirs);
		Object.assign(note, meta, { base: theirs });
		note.clashes.push(...lost);
		persist(note, copy);
		Y.applyUpdate(note.doc, Y.encodeStateAsUpdate(copy, Y.encodeStateVector(note.doc)));
		copy.destroy();
		deliverClashes(note);
	}

	async function pull(note) {
		const remote = await readNote(me, note.url, config.maxBytes);
		if (remote) take(note, remote);
		else setDeleted(note);
	}

	async function save(note) {
		for (let attempt = 0; attempt < 5 && dirty(note); attempt++) {
			const body = text(note);
			if (Buffer.byteLength(body) > config.maxBytes) {
				tell(note, { type: 'save', ok: false, reason: 'too large' });
				return;
			}
			if (!note.etag) {
				await pull(note);
				continue;
			}
			note.sent = body;
			persist(note);
			if (await writeNote(me, note.url, { ...note, text: body })) {
				note.base = body;
				note.etag = null;
				persist(note);
			}
			// Either way the version now on the pod is read: it gives the next ETag
			// only for text that has been merged.
			await pull(note);
		}
		if (dirty(note)) throw new Error('save keeps being refused');
	}

	function flush(note) {
		clearTimeout(note.retry);
		note.saving++;
		return queued(note, async () => {
			try {
				await save(note);
				if (note.failing) {
					note.failing = false;
					note.wait = config.retryMs;
					tell(note, { type: 'save', ok: true });
				}
				// Kept in memory only for this save; let it go now.
				if (!note.doc.getConnectionsCount()) setTimeout(() => server.hocuspocus.unloadDocument(note.doc));
			} catch (error) {
				console.error(`saving ${note.url}: ${error.message}`);
				note.failing = true;
				tell(note, { type: 'save', ok: false, reason: error.message });
				if (!stopping) note.retry = setTimeout(() => flush(note), note.wait);
				note.wait = Math.min(note.wait * 2, config.retryMs * 60);
			} finally {
				note.saving--;
			}
		});
	}

	async function load(doc, url) {
		const saved = stored(file(url));
		const note = { url, doc, queue: Promise.resolve(), wait: config.retryMs, saving: 0, clients: new Map(), base: '', clashes: [] };
		if (saved) {
			const { state, clients, ...rest } = saved;
			Object.assign(note, rest);
			Y.applyUpdate(doc, Buffer.from(state, 'base64'));
		}
		try {
			const remote = await readNote(me, url, config.maxBytes);
			if (remote && saved) take(note, remote);
			else if (remote) {
				const { text: initial, ...meta } = remote;
				Object.assign(note, meta, { base: initial });
				doc.getText('content').insert(0, initial);
				persist(note);
			} else if (saved) setDeleted(note);
			else throw new Error('no such note');
		} catch (error) {
			// With stored state the session continues while the pod is away.
			if (!saved) {
				console.error(`loading ${url}: ${error.reason ?? error.message}`);
				throw error.reason ? error : refuse('unavailable');
			}
		}
		notes.set(url, note);
		owed.delete(url);
		doc.on('update', () => persist(note));
		const check = () =>
			queued(note, async () => {
				const etag = await etagOf(me, url);
				if (etag === null) setDeleted(note);
				else if (etag !== note.etag || note.deleted) await pull(note);
				if (dirty(note) && !note.failing) void flush(note);
			}).catch(() => {});
		note.stopWatching = watchNote(me, url, () => queued(note, () => pull(note)).catch(() => {}), config.retryMs);
		note.poll = setInterval(check, config.pollMs);
		if (dirty(note)) setTimeout(() => flush(note), config.saveMs);
	}

	function isOpen(url) {
		if (server.hocuspocus.documents.get(url)?.getConnectionsCount()) return true;
		// Also while the pod does not hold the text yet: a sync comparing its file
		// with the older copy there would file a conflict.
		const note = notes.get(url);
		if (owed.has(url) || (note && (note.saving || note.failing || dirty(note)))) return true;
		const gone = vanished.get(url);
		for (const [client, until] of gone ?? []) if (until < Date.now()) gone.delete(client);
		return !!gone?.size;
	}

	const vanish = (url, client) => {
		if (!vanished.has(url)) vanished.set(url, new Map());
		vanished.get(url).set(client, Date.now() + config.vanishedMs);
	};

	// Access is asked again while the session lasts; silence ends the connection.
	const rechecks = new Map();
	function watchAccess(connection) {
		const timers = {};
		rechecks.set(connection, timers);
		timers.ask = setInterval(() => {
			connection.requestToken();
			timers.answer ??= setTimeout(() => connection.close({ code: 4408, reason: 'no fresh ticket' }), config.answerMs);
		}, config.recheckMs);
	}

	function left(url, connection, clientId, event) {
		const timers = rechecks.get(connection);
		clearInterval(timers?.ask);
		clearTimeout(timers?.answer);
		rechecks.delete(connection);
		const note = notes.get(url);
		if (!note || stopping) return;
		note.clients.delete(connection);
		// The client said goodbye, or closed its socket properly; anything else and it
		// may still hold text, so the note stays open for a while.
		const clean = event?.reason === 'provider_initiated' || [1000, 1001, 1005, 4403].includes(event?.code);
		if (!clean) vanish(url, clientId);
		persist(note);
	}

	const server = new Server({
		port: config.port,
		address: config.host,
		quiet: true,
		stopOnSignals: false,
		debounce: config.saveMs,
		maxDebounce: config.saveMaxMs,
		timeout: config.idleMs,
		websocketOptions: { maxPayload: config.maxBytes * 4 },

		async onAuthenticate({ token, documentName, connectionConfig }) {
			const { write } = await admit(token, documentName, config.pods);
			connectionConfig.readOnly = !write;
		},

		async onLoadDocument({ document, documentName }) {
			await load(document, documentName);
		},

		async connected({ documentName, connection, requestParameters }) {
			const note = notes.get(documentName);
			const client = requestParameters.get('client') ?? connection.socketId;
			vanished.get(documentName)?.delete(client);
			note.clients.set(connection, client);
			connection.onClose((_document, event) => left(documentName, connection, client, event));
			watchAccess(connection);
			persist(note);
			if (note.deleted) connection.sendStateless(JSON.stringify({ type: 'deleted' }));
			if (note.failing) connection.sendStateless(JSON.stringify({ type: 'save', ok: false }));
			deliverClashes(note);
		},

		async onTokenSync({ token, documentName, connection }) {
			const timers = rechecks.get(connection);
			try {
				const { write } = await admit(token, documentName, config.pods);
				connection.readOnly = !write;
				connection.sendStateless(JSON.stringify({ type: 'access', write }));
			} catch (error) {
				// A pod that cannot answer takes nobody's access away.
				if (error.reason !== 'unavailable') {
					connection.sendStateless(JSON.stringify({ type: 'refused' }));
					connection.close({ code: 4403, reason: 'access removed' });
				}
			} finally {
				clearTimeout(timers?.answer);
				if (timers) delete timers.answer;
			}
		},

		async onStoreDocument({ documentName }) {
			const note = notes.get(documentName);
			if (note) await flush(note);
		},

		// Rejecting keeps the document in memory: a save is still owed.
		async beforeUnloadDocument({ documentName }) {
			if (!stopping && notes.get(documentName)?.failing) throw new Error('');
		},

		async afterUnloadDocument({ documentName }) {
			const note = notes.get(documentName);
			if (!note) return;
			notes.delete(documentName);
			note.stopWatching();
			clearInterval(note.poll);
			clearTimeout(note.retry);
		},

		async onRequest({ request, response }) {
			const url = new URL(request.url, 'http://local');
			const answer = (status, body) => {
				response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
				response.end(JSON.stringify(body));
			};
			if (url.pathname === '/healthz') answer(200, { ok: true });
			else if (url.pathname === '/status') {
				const note = url.searchParams.get('note') ?? '';
				try {
					await admit(request.headers['x-solid-ticket'], note, config.pods);
					answer(200, { open: isOpen(note) });
				} catch (error) {
					answer(error.reason === 'unavailable' ? 503 : 403, { error: error.reason });
				}
			} else answer(404, {});
			// Stops Hocuspocus from answering a second time.
			throw undefined;
		},
	});

	// What a stopped process still owed: people who were connected count as vanished,
	// and text that never reached the pod is saved now.
	for (const name of readdirSync(config.dataDir).filter((n) => n.endsWith('.json'))) {
		const saved = stored(join(config.dataDir, name));
		if (!allowedNote(saved.url, config.pods)) continue;
		for (const client of saved.clients) vanish(saved.url, client);
		const doc = new Y.Doc();
		Y.applyUpdate(doc, Buffer.from(saved.state, 'base64'));
		if (!saved.deleted && doc.getText('content').toString() !== saved.base) owed.add(saved.url);
		doc.destroy();
	}

	await server.listen();

	const direct = [];
	for (const url of owed) {
		server.hocuspocus.openDirectConnection(url).then(
			async (connection) => {
				direct.push(connection);
				const note = notes.get(url);
				await flush(note);
				// Leaving at once is safe: a failed save keeps the document by itself.
				direct.splice(direct.indexOf(connection), 1);
				await connection.disconnect();
			},
			(error) => console.error(`recovering ${url}: ${error.message ?? error.reason}`),
		);
	}

	return {
		port: server.address.port,
		async stop() {
			stopping = true;
			await Promise.all([...notes.values()].map((note) => flush(note)));
			await Promise.all(direct.map((c) => c.disconnect()));
			// A document nobody is connected to would keep destroy() waiting.
			for (const doc of server.hocuspocus.documents.values()) {
				if (!doc.getConnectionsCount()) await server.hocuspocus.unloadDocument(doc);
			}
			await server.destroy();
		},
	};
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	const config = settings(process.env);
	const running = await start(config);
	console.log(`live server listening on ${config.host}:${running.port}`);
	for (const signal of ['SIGINT', 'SIGTERM']) {
		process.once(signal, () => {
			// Whatever cannot be saved in time is on disk and saved at the next start.
			setTimeout(() => process.exit(1), 15_000).unref();
			running.stop().then(() => process.exit(0));
		});
	}
}
