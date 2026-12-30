/**
 * Minimal Solid client: client-credentials login with DPoP, and container walking.
 *
 * Uses WebCrypto only — no @inrupt/* dependencies. The pod server converts RDF to
 * JSON-LD via content negotiation, so no RDF parser is needed either.
 */

import { requestUrl } from 'obsidian';

/** The subset of fetch's Response this module actually uses. */
export interface FetchResponse {
	ok: boolean;
	status: number;
	headers: Headers;
	json(): Promise<unknown>;
	text(): Promise<string>;
	arrayBuffer(): Promise<ArrayBuffer>;
}

export type Fetcher = {
	(url: string, init?: RequestInit): Promise<FetchResponse>;
	/** Who the token says we are. Absent for the anonymous fetcher. */
	webId?: string;
	/**
	 * Lets one other server ask the pod, once, what we may do with `url`: our access
	 * token and a proof good for a single `HEAD` there. Absent for the anonymous fetcher.
	 */
	ticket?: (url: string) => Promise<string>;
};

export interface PodResource {
	url: string;
	isContainer: boolean;
	modified: string;
	contentType: string;
	/** Bytes, or 0 when the server does not publish it. */
	size: number;
}

const b64url = (bytes: Uint8Array | string): string => {
	const bin =
		typeof bytes === 'string'
			? bytes
			: Array.from(bytes, (b) => String.fromCharCode(b)).join('');
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

async function signJwt(
	key: CryptoKeyPair,
	header: object,
	payload: object,
): Promise<string> {
	const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
	const sig = await crypto.subtle.sign(
		{ name: 'ECDSA', hash: 'SHA-256' },
		key.privateKey,
		new TextEncoder().encode(data),
	);
	return `${data}.${b64url(new Uint8Array(sig))}`;
}

/**
 * Adapts Obsidian's `requestUrl` to fetch's shape. Pod hosts are arbitrary and
 * cross-origin, and plain `fetch` is blocked by CORS and unreliable on mobile —
 * `requestUrl` is the API Obsidian ships specifically for this.
 */
async function requestUrlFetch(
	url: string,
	init: RequestInit = {},
): Promise<FetchResponse> {
	const headers: Record<string, string> = {};
	if (init.headers) {
		new Headers(init.headers).forEach((v, k) => (headers[k] = v));
	}
	const res = await requestUrl({
		url,
		method: init.method ?? 'GET',
		headers,
		body: init.body as string | ArrayBuffer | undefined,
		throw: false,
	});
	return {
		ok: res.status >= 200 && res.status < 300,
		status: res.status,
		headers: new Headers(res.headers),
		json: async () => res.json as unknown,
		text: async () => res.text,
		arrayBuffer: async () => res.arrayBuffer,
	};
}

/** Anonymous fetcher — enough to read any public pod. */
export const anonymousFetch: Fetcher = requestUrlFetch;

/**
 * Logs in with client credentials (created in the pod's account page) and returns
 * a fetcher that signs every request with a fresh DPoP proof. Re-authenticates once
 * on 401 so a long sync outliving the access token still completes.
 */
export async function createFetcher(
	issuer: string,
	clientId: string,
	clientSecret: string,
): Promise<Fetcher> {
	const key = await crypto.subtle.generateKey(
		{ name: 'ECDSA', namedCurve: 'P-256' },
		false,
		['sign', 'verify'],
	);
	const pub = await crypto.subtle.exportKey('jwk', key.publicKey);
	const jwk = { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y };

	const proof = (htu: string, htm: string) =>
		signJwt(
			key,
			{ alg: 'ES256', typ: 'dpop+jwt', jwk },
			{
				htu,
				htm,
				jti: crypto.randomUUID(),
				iat: Math.floor(Date.now() / 1000),
			},
		);

	const tokenUrl = new URL('/.oidc/token', issuer).href;
	const getToken = async (): Promise<string> => {
		const res = await requestUrlFetch(tokenUrl, {
			method: 'POST',
			headers: {
				authorization: `Basic ${b64url(
					`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
				)}`,
				'content-type': 'application/x-www-form-urlencoded',
				dpop: await proof(tokenUrl, 'POST'),
			},
			body: 'grant_type=client_credentials&scope=webid',
		});
		if (!res.ok) {
			throw new Error(
				`Solid login failed (${res.status}). Check the client ID and secret.`,
			);
		}
		return ((await res.json()) as { access_token: string }).access_token;
	};

	let token = await getToken();
	let mintedAt = Date.now();

	const send = (url: string, init: RequestInit, method: string) =>
		proof(url, method).then((dpop) =>
			requestUrlFetch(url, {
				...init,
				method,
				headers: {
					...init.headers,
					authorization: `DPoP ${token}`,
					dpop,
				},
			}),
		);

	// Read off the token we already hold rather than asking the pod again: the
	// issuer put it there to say who this client acts as.
	let webId: string | undefined;
	try {
		const claims = JSON.parse(
			atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')),
		) as { webid?: string };
		webId = claims.webid;
	} catch {
		// An opaque token carries no claims; the caller reports that it cannot name us.
	}

	const fetcher: Fetcher = async (url, init = {}) => {
		const method = init.method ?? 'GET';
		const res = await send(url, init, method);
		// A pod that does not honour our issuer answers 401 to everything, so
		// without this a foreign container would mint a token per resource.
		if (res.status !== 401 || Date.now() - mintedAt < FRESH_TOKEN_MS) return res;
		token = await getToken();
		mintedAt = Date.now();
		return send(url, init, method);
	};
	fetcher.webId = webId;
	fetcher.ticket = async (url) => {
		// Nobody retries a ticket on 401 for us, so an old token is replaced first.
		if (Date.now() - mintedAt > TICKET_TOKEN_MS) {
			token = await getToken();
			mintedAt = Date.now();
		}
		return JSON.stringify({ token, dpop: await proof(url, 'HEAD') });
	};
	return fetcher;
}

/** A 401 sooner than this after minting is a refusal, not an expiry. */
const FRESH_TOKEN_MS = 10_000;

/** Access tokens live ten minutes on Community Solid Server; a ticket never uses one near its end. */
const TICKET_TOKEN_MS = 5 * 60_000;

/** A logged-in pod account: what it owns, and a way to mint a token for it. */
export interface Account {
	/** Pod roots the account owns, each ending in `/`. */
	pods: string[];
	webIds: string[];
	/** Each call leaves one more client-credentials entry on the account. */
	mint(webId: string): Promise<{ clientId: string; clientSecret: string }>;
}

/**
 * The WebID that lives inside `pod`. Without a pod, or with an account holding one
 * WebID (an outside WebID linked to it), that one; never another pod's.
 */
export const webIdFor = (account: Account, pod?: string) =>
	(pod && account.webIds.find((w) => w.startsWith(pod))) ||
	(!pod || account.webIds.length === 1 ? account.webIds[0] : undefined);

/**
 * Mints client credentials through the pod's account API, so the user never has to
 * find them by hand. The password is used for this one exchange and never stored.
 */
export async function createClientCredentials(
	issuer: string,
	email: string,
	password: string,
): Promise<{ clientId: string; clientSecret: string }> {
	const account = await logInToAccount(issuer, email, password);
	const webId = webIdFor(account);
	if (!webId) throw new Error('No WebID found on this account.');
	return account.mint(webId);
}

/** Logs in to the account API and reads which pods and WebIDs the account has. */
export async function logInToAccount(
	issuer: string,
	email: string,
	password: string,
): Promise<Account> {
	async function call<T>(
		what: string,
		url: string,
		init: RequestInit = {},
	): Promise<T> {
		const res = await requestUrlFetch(url, init);
		if (!res.ok) throw new Error(`${what} failed (${res.status})`);
		return (await res.json()) as T;
	}

	type Controls = { controls: Record<string, Record<string, string>> };
	const authHeader = (token: string) => ({
		authorization: `CSS-Account-Token ${token}`,
	});
	const index = new URL('/.account/', issuer).href;
	const control = (c: Controls, group: string, name: string) => {
		const url = c.controls[group]?.[name];
		if (!url) throw new Error(`This pod has no ${group}.${name} endpoint.`);
		return url;
	};

	const anon = await call<Controls>('Reading account controls', index);
	const { authorization } = await call<{ authorization: string }>(
		'Login',
		control(anon, 'password', 'login'),
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ email, password }),
		},
	);

	const account = await call<Controls>('Reading account', index, {
		headers: authHeader(authorization),
	});
	const { webIdLinks } = await call<{
		webIdLinks?: Record<string, unknown>;
	}>('Reading WebID', control(account, 'account', 'webId'), {
		headers: authHeader(authorization),
	});
	// Listing pods is a convenience: a server without the endpoint still logs in.
	const podList = account.controls.account?.pod;
	const { pods } = podList
		? await call<{ pods?: Record<string, unknown> }>('Reading pods', podList, {
				headers: authHeader(authorization),
			})
		: { pods: {} };

	return {
		pods: Object.keys(pods ?? {}),
		webIds: Object.keys(webIdLinks ?? {}),
		async mint(webId) {
			const created = await call<{ id: string; secret: string }>(
				'Creating credentials',
				control(account, 'account', 'clientCredentials'),
				{
					method: 'POST',
					headers: {
						...authHeader(authorization),
						'content-type': 'application/json',
					},
					body: JSON.stringify({ name: 'obsidian-solid-sync', webId }),
				},
			);
			return { clientId: created.id, clientSecret: created.secret };
		},
	};
}

const IANA = 'http://www.w3.org/ns/iana/media-types/';
const LDP_CONTAINS = 'http://www.w3.org/ns/ldp#contains';
const DC_MODIFIED = 'http://purl.org/dc/terms/modified';
const POSIX_SIZE = 'http://www.w3.org/ns/posix/stat#size';
// Community Solid Server publishes the media type as this literal instead of an
// IANA-namespaced @type — servers that do neither leave content type unknown.
const MA_FORMAT = 'http://www.w3.org/ns/ma-ont#format';

type JsonLdNode = Record<string, unknown> & { '@id'?: string };

/**
 * Collects a predicate across every node sharing an @id. The server splits one
 * subject over several JSON-LD nodes, so looking at only the first loses triples.
 */
function collect(graph: JsonLdNode[], id: string, predicate: string): unknown[] {
	return graph
		.filter((n) => n['@id'] === id)
		.flatMap((n): unknown[] => {
			const v: unknown = n[predicate];
			return Array.isArray(v) ? (v as unknown[]) : v === undefined ? [] : [v];
		});
}

function describe(graph: JsonLdNode[], url: string): PodResource {
	const types = collect(graph, url, '@type').map(String);
	const ianaType = types.find((t) => t.startsWith(IANA));
	const format = collect(graph, url, MA_FORMAT)[0] as
		| { '@value'?: string }
		| undefined;
	const mediaType = ianaType
		? ianaType.slice(IANA.length).replace(/#Resource$/, '')
		: (format?.['@value'] ?? '');
	const modified = collect(graph, url, DC_MODIFIED)[0] as
		| { '@value'?: string }
		| undefined;
	const size = collect(graph, url, POSIX_SIZE)[0] as
		| { '@value'?: string }
		| undefined;
	return {
		url,
		isContainer: url.endsWith('/'),
		modified: modified?.['@value'] ?? '',
		// Absent on servers that do not publish it — 0 then means "unknown", and
		// an unknown size must never look oversized.
		size: Number(size?.['@value'] ?? 0),
		contentType: mediaType,
	};
}

/**
 * Whether we may write here, read off `WAC-Allow: user="read write", public="read"`.
 *
 * `undefined` means the server did not say — the header is part of WAC, and a pod
 * running ACP omits it. Unknown must not read as "no": the caller tries the write
 * and learns from the 403 instead.
 */
export function canWriteFrom(headers: Headers): boolean | undefined {
	const header = headers.get('wac-allow');
	if (!header) return undefined;
	const modes = /user\s*=\s*"([^"]*)"/i.exec(header)?.[1] ?? '';
	return modes.split(/\s+/).includes('write');
}

/**
 * Desktop Obsidian's `requestUrl` goes through Chromium's HTTP cache. A pod
 * sends `Last-Modified` and no `Cache-Control`, which Chromium reads as
 * license to serve a GET made seconds earlier — including one made before a
 * push we just did. Every GET a sync decision depends on carries this.
 */
export const NO_CACHE = { 'Cache-Control': 'no-cache' };

/** Lists one container's direct children, and what we may do with it. */
export async function listContainer(
	fetcher: Fetcher,
	url: string,
): Promise<{ children: PodResource[]; canWrite: boolean | undefined }> {
	const res = await fetcher(url, {
		headers: { Accept: 'application/ld+json', ...NO_CACHE },
	});
	if (!res.ok) {
		throw Object.assign(new Error(`${res.status} listing ${url}`), {
			status: res.status,
		});
	}
	const graph = (await res.json()) as JsonLdNode[];
	return {
		children: collect(graph, url, LDP_CONTAINS)
			.map((c) => (c as { '@id': string })['@id'])
			.map((child) => describe(graph, child)),
		canWrite: canWriteFrom(res.headers),
	};
}

const WALK_CONCURRENCY = 8;

/**
 * Lists several containers, a few at a time, settled in the order given. One listing
 * is a full round trip, and a slow pod makes dozens of them in a row the whole wait.
 */
export async function listAll(
	fetcher: Fetcher,
	urls: string[],
): Promise<PromiseSettledResult<Awaited<ReturnType<typeof listContainer>>>[]> {
	const listings: PromiseSettledResult<Awaited<ReturnType<typeof listContainer>>>[] = [];
	for (let i = 0; i < urls.length; i += WALK_CONCURRENCY) {
		listings.push(
			...(await Promise.allSettled(
				urls.slice(i, i + WALK_CONCURRENCY).map((url) => listContainer(fetcher, url)),
			)),
		);
	}
	return listings;
}

/**
 * Walks a container recursively. Unreadable sub-containers are reported, not fatal,
 * with why: an HTTP status the pod answered, or the network error that stopped it.
 * `canWrite` describes the root — permissions can differ per sub-container, but the
 * root is what a push to a new note has to go through.
 */
export async function walk(
	fetcher: Fetcher,
	root: string,
): Promise<{
	resources: PodResource[];
	unreadable: { url: string; reason: string }[];
	canWrite: boolean | undefined;
}> {
	const resources: PodResource[] = [];
	const unreadable: { url: string; reason: string }[] = [];
	let level = [root];
	const seen = new Set(level);
	let canWrite: boolean | undefined;

	// A level's listings go out together and are read back in queue order, so the
	// result is exactly the one-by-one walk's.
	while (level.length) {
		const listings = await listAll(fetcher, level);
		const next: string[] = [];
		listings.forEach((listing, i) => {
			const url = level[i] as string;
			if (listing.status === 'rejected') {
				const { status, message } = listing.reason as Error & { status?: number };
				unreadable.push({
					url,
					reason: status ? String(status) : `network error: ${message}`,
				});
				return;
			}
			if (url === root) canWrite = listing.value.canWrite;
			for (const child of listing.value.children) {
				if (seen.has(child.url)) continue;
				seen.add(child.url);
				if (child.isContainer) next.push(child.url);
				else resources.push(child);
			}
		});
		level = next;
	}
	return { resources, unreadable, canWrite };
}
