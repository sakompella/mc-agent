/** One step of turning `a` into `b`: `a[i1:i2]` becomes `b[j1:j2]`. */
interface Opcode {
	readonly tag: "equal" | "replace" | "delete" | "insert";
	readonly i1: number;
	readonly i2: number;
	readonly j1: number;
	readonly j2: number;
}

type Match = readonly [i: number, j: number, size: number];

const POPULAR_FROM = 200;

/** Python's `difflib.SequenceMatcher(None, a, b)` with its default autojunk: an item of `b` that is more than 1% of a `b` of 200 or more never starts a match. */
const matcher = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => {
	const b2j = new Map<string, Array<number>>();

	b.forEach((item, index) => {
		const indices = b2j.get(item) ?? [];
		indices.push(index);
		b2j.set(item, indices);
	});

	if (b.length >= POPULAR_FROM) {
		const most = Math.floor(b.length / 100) + 1;

		for (const [item, indices] of b2j) if (indices.length > most) b2j.delete(item);
	}

	const longest = (alo: number, ahi: number, blo: number, bhi: number): Match => {
		let [besti, bestj, best] = [alo, blo, 0];
		let lengths = new Map<number, number>();

		for (let i = alo; i < ahi; i++) {
			const next = new Map<number, number>();

			for (const j of b2j.get(a[i] ?? "") ?? []) {
				if (j < blo) continue;

				if (j >= bhi) break;
				const k = (lengths.get(j - 1) ?? 0) + 1;
				next.set(j, k);

				if (k > best) [besti, bestj, best] = [i - k + 1, j - k + 1, k];
			}

			lengths = next;
		}

		while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) [besti, bestj, best] = [besti - 1, bestj - 1, best + 1];

		while (besti + best < ahi && bestj + best < bhi && a[besti + best] === b[bestj + best]) best += 1;

		return [besti, bestj, best];
	};

	const matchingBlocks = (): ReadonlyArray<Match> => {
		const queue: Array<readonly [number, number, number, number]> = [[0, a.length, 0, b.length]];
		const found: Array<Match> = [];

		for (let range = queue.pop(); range !== undefined; range = queue.pop()) {
			const [alo, ahi, blo, bhi] = range;
			const [i, j, k] = longest(alo, ahi, blo, bhi);

			if (k === 0) continue;

			found.push([i, j, k]);

			if (alo < i && blo < j) queue.push([alo, i, blo, j]);

			if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
		}

		found.sort(([ai, aj, ak], [bi, bj, bk]) => ai - bi || aj - bj || ak - bk);
		const joined: Array<Match> = [];
		let [i1, j1, k1] = [0, 0, 0];

		for (const [i2, j2, k2] of found) {
			if (i1 + k1 === i2 && j1 + k1 === j2) {
				k1 += k2;
			} else {
				if (k1 > 0) joined.push([i1, j1, k1]);

				[i1, j1, k1] = [i2, j2, k2];
			}
		}

		if (k1 > 0) joined.push([i1, j1, k1]);

		return [...joined, [a.length, b.length, 0]];
	};

	const opcodes = (): ReadonlyArray<Opcode> => {
		let [i, j] = [0, 0];

		return matchingBlocks().flatMap(([ai, bj, size]): ReadonlyArray<Opcode> => {
			const tag = i < ai && j < bj ? "replace" : i < ai ? "delete" : j < bj ? "insert" : undefined;
			const change: ReadonlyArray<Opcode> = tag === undefined ? [] : [{ tag, i1: i, i2: ai, j1: j, j2: bj }];
			[i, j] = [ai + size, bj + size];

			return size > 0 ? [...change, { tag: "equal", i1: ai, i2: i, j1: bj, j2: j }] : change;
		});
	};

	return { opcodes };
};

/** `SequenceMatcher.get_grouped_opcodes(context)`: the changes, each group with up to `context` equal lines around it. */
const groups = (codes: ReadonlyArray<Opcode>, context: number): ReadonlyArray<ReadonlyArray<Opcode>> => {
	const all = codes.length === 0 ? [{ tag: "equal", i1: 0, i2: 1, j1: 0, j2: 1 } satisfies Opcode] : [...codes];
	const first = all[0];
	const last = all.at(-1);

	if (first?.tag === "equal") all[0] = { ...first, i1: Math.max(first.i1, first.i2 - context), j1: Math.max(first.j1, first.j2 - context) };

	if (last?.tag === "equal") all[all.length - 1] = { ...last, i2: Math.min(last.i2, last.i1 + context), j2: Math.min(last.j2, last.j1 + context) };
	const found: Array<ReadonlyArray<Opcode>> = [];
	let group: Array<Opcode> = [];

	for (const code of all) {
		let { i1, j1 } = code;

		if (code.tag === "equal" && code.i2 - code.i1 > 2 * context) {
			group.push({ ...code, i2: Math.min(code.i2, i1 + context), j2: Math.min(code.j2, j1 + context) });
			found.push(group);
			group = [];
			[i1, j1] = [Math.max(i1, code.i2 - context), Math.max(j1, code.j2 - context)];
		}

		group.push({ ...code, i1, j1 });
	}

	if (group.length > 0 && !(group.length === 1 && group[0]?.tag === "equal")) found.push(group);

	return found;
};

const range = (start: number, stop: number): string => {
	const length = stop - start;

	if (length === 1) return String(start + 1);

	return `${length === 0 ? start : start + 1},${length}`;
};

/** Python's `"".join(difflib.unified_diff(a, b, from, to, n=context))` over lines that keep their ends. */
export const unifiedDiff = (a: ReadonlyArray<string>, b: ReadonlyArray<string>, from: string, to: string, context: number): string => {
	const found = groups(matcher(a, b).opcodes(), context);

	if (found.length === 0) return "";

	const hunk = (group: ReadonlyArray<Opcode>): string => {
		const head = group[0];
		const tail = group.at(-1);

		if (head === undefined || tail === undefined) return "";

		const lines = group.flatMap((code) => {
			if (code.tag === "equal") return a.slice(code.i1, code.i2).map((line) => ` ${line}`);
			const removed = code.tag === "insert" ? [] : a.slice(code.i1, code.i2).map((line) => `-${line}`);
			const added = code.tag === "delete" ? [] : b.slice(code.j1, code.j2).map((line) => `+${line}`);

			return [...removed, ...added];
		});

		return `@@ -${range(head.i1, tail.i2)} +${range(head.j1, tail.j2)} @@\n${lines.join("")}`;
	};

	return `--- ${from}\n+++ ${to}\n${found.map(hunk).join("")}`;
};
