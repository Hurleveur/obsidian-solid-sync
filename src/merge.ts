/**
 * Two programs save one `data.json`: the plugin and the headless runner. Each keeps
 * the copy it last read as `base`, and a key goes to whoever changed it since. A key
 * both changed is `preferred`'s.
 */
export function mergeKeys(
	base: Record<string, unknown>,
	preferred: Record<string, unknown>,
	other: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of new Set([...Object.keys(other), ...Object.keys(preferred), ...Object.keys(base)])) {
		const value = same(base[key], preferred[key]) ? other[key] : preferred[key];
		if (value !== undefined) out[key] = value;
	}
	return out;
}

/** The same for a whole `data.json`, whose sync record is merged note by note. */
export function mergeData(
	base: Record<string, unknown>,
	preferred: Record<string, unknown>,
	other: Record<string, unknown>,
): Record<string, unknown> {
	const record = (d: Record<string, unknown>) => (d.state ?? {}) as Record<string, unknown>;
	return {
		...mergeKeys(base, preferred, other),
		state: mergeKeys(record(base), record(preferred), record(other)),
	};
}

/** Makes `target` equal `source`, keeping the object others hold a reference to. */
export function assignInPlace(target: object, source: object): void {
	const into = target as Record<string, unknown>;
	const from = source as Record<string, unknown>;
	for (const key of Object.keys(into)) if (!(key in from)) delete into[key];
	for (const key of Object.keys(from)) if (!same(into[key], from[key])) into[key] = from[key];
}

export const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
