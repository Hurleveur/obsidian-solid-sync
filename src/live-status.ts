/**
 * What a sync asks the live typing server before it touches a note: is somebody
 * typing in it now? Kept apart from the editor side, which the headless runner has
 * no use for.
 */
import { requestUrl } from 'obsidian';
import type { Fetcher } from './solid';

/** A live server that does not answer: how long a note waits for it. */
export const HOLD_MS = 10 * 60_000;
/** While a note is open live, how long until it is looked at again. */
export const LIVE_RECHECK_MS = 30_000;
const ANSWER_MS = 10_000;

/**
 * One spelling per note. A pod answers to `a,b.md` and `a%2Cb.md` alike, and the live
 * server names a session by the address: two spellings would be two sessions.
 */
export function liveName(url: string): string {
	const { origin, pathname } = new URL(url);
	return origin + pathname.split('/').map((s) => encodeURIComponent(decodeURIComponent(s))).join('/');
}

/** `null`: the server did not say. Refused is `false`, as nobody we could disturb is in it. */
export async function isOpenLive(server: string, fetcher: Fetcher, url: string): Promise<boolean | null> {
	const note = liveName(url);
	if (!fetcher.ticket) return null;
	const headers = { 'x-solid-ticket': await fetcher.ticket(note) };
	const asked = requestUrl({
		url: `${server.replace(/\/+$/, '')}/status?note=${encodeURIComponent(note)}`,
		headers,
		throw: false,
	}).then(
		(res) => {
			if (res.status === 403) return false;
			const open = res.status === 200 ? (res.json as { open?: unknown }).open : null;
			return typeof open === 'boolean' ? open : null;
		},
	).catch(() => null);
	// `requestUrl` waits as long as the other side likes.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ANSWER_MS)));
	return Promise.race([asked, late]).finally(() => clearTimeout(timer));
}
