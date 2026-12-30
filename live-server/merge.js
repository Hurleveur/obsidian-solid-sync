import DMP from 'diff-match-patch';

// Ranges of `from` that the change to `to` removed, and ranges of `to` it added.
function ranges(dmp, from, to) {
	const diffs = dmp.diff_main(from, to);
	dmp.diff_cleanupSemantic(diffs);
	const removed = [];
	const added = [];
	let a = 0;
	let b = 0;
	for (const [op, s] of diffs) {
		if (op < 0) removed.push([a, a + s.length]);
		if (op > 0) added.push([b, b + s.length]);
		if (op <= 0) a += s.length;
		if (op >= 0) b += s.length;
	}
	return { diffs, removed, added };
}

/**
 * Applies what an outside writer changed since `base` to the live text in `ytext`.
 * Returns the versions that did not survive whole, so they can be kept and shown.
 */
export function mergeOutside(ytext, base, theirs) {
	const dmp = new DMP();
	const live = ytext.toString();
	let merged = theirs;
	let dropped = false;
	if (live !== base) {
		const [out, applied] = dmp.patch_apply(dmp.patch_make(base, theirs), live);
		merged = out;
		dropped = applied.includes(false);
	}
	const step = ranges(dmp, live, merged);
	const typed = live === base ? [] : ranges(dmp, base, live).added;
	// Words typed here that the outside edit removed or replaced.
	const overwritten = typed.some(([a, b]) => step.removed.some(([c, d]) => a < d && c < b));
	let at = 0;
	for (const [op, s] of step.diffs) {
		if (op === 0) at += s.length;
		else if (op < 0) ytext.delete(at, s.length);
		else {
			ytext.insert(at, s);
			at += s.length;
		}
	}
	return [...(overwritten ? [live] : []), ...(dropped ? [theirs] : [])];
}
