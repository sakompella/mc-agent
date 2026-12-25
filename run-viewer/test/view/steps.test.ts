import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { codeOf, pathOf, stepKey, steps, type CallStep, type Step } from "../../src/view/steps.ts";
import type { Moment, Run, ToolMoment as Tool } from "../../src/wire.ts";

const START = 1_800_000_000_000;

const run = (moments: Moment[]): Run => ({
	id: "r",
	startedAt: START,
	endedAt: null,
	status: "finished",
	objective: null,
	model: null,
	set: null,
	frameSize: null,
	segment: null,
	nextSegment: null,
	evaluator: null,
	latency: {},
	resources: [],
	moments: moments.toSorted((a, b) => a.at - b.at),
});

/** A run's moments: turns of words and tool calls; a bash call starts a command that runs programs, a read shows an image, a parallel call makes calls, and code asks a model about an image. */
function moments(tc: hegel.TestCase): Moment[] {
	const out: Moment[] = [{ kind: "event", at: START + 1, text: "go" }];

	let at = START + 10,
		bashId = 0;

	const tool = (id: string, name: string, args: Tool["args"], extra: Partial<Tool> = {}): Tool => ({
		kind: "tool",
		id,
		at,
		end: at + 50,
		name,
		args,
		ok: tc.draw(gs.booleans()),
		result: "r",
		...extra,
	});

	const callMoments = (id: string, choice: number, batch?: { batch: string; index: number }): Moment[] => {
		if (choice === 0) {
			const command = ++bashId,
				programs = tc.draw(gs.integers({ minValue: 0, maxValue: 2 }));

			return [
				tool(id, "bash", { command: `bun run ${id}.ts` }, { ...batch, bash: command }),
				{ kind: "bash", at: at + 5, end: at + 40, id: command, command: `bun run ${id}.ts`, mode: "waited", span: `s${command}`, status: "exit 0", tail: null, output: null },
				...Array.from({ length: programs }, (_, i): Moment => ({
					kind: "execution",
					at: at + 6 + i,
					end: at + 30,
					execution: `x-${id}-${i}`,
					program: "/work/a.ts",
					source: `v${id}`,
					claimedParent: `s${command}`,
					bash: command,
					spendUsd: 0,
				})),
			];
		}

		if (choice === 1) return [tool(id, "read", { path: "/work/frame.png" }, batch), { kind: "look", at: at + 50, image: `i${id}`, via: "read", label: "/work/frame.png", call: id }];

		return [tool(id, "write", { path: tc.draw(gs.sampledFrom(["/work/a.ts", "/work/b.ts"])), content: `content ${id}` }, batch)];
	};

	for (let turn = 0; turn < tc.draw(gs.integers({ minValue: 0, maxValue: 8 })); turn++) {
		at += tc.draw(gs.integers({ minValue: 100, maxValue: 5_000 }));
		out.push({ kind: "turn", at: at - 90, end: at, model: null, tokens: {}, cost: 0, playedMs: null, error: null, task: null }, { kind: "words", at, text: "next", thinking: "" });

		const choice = tc.draw(gs.integers({ minValue: 0, maxValue: 4 })),
			id = `c${turn}`;

		if (choice === 3) {
			const count = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
			out.push(
				tool(id, "parallel", { tool_uses: [] }),
				...Array.from({ length: count }, (_, index) => callMoments(`${id}.${index}`, tc.draw(gs.integers({ minValue: 0, maxValue: 2 })), { batch: id, index })).flat(),
			);
		} else if (choice === 4) {
			out.push(
				{ kind: "llm", at, end: at + 20, name: "llm.generate", alias: "main", status: "ok", cost: 0, tokens: {}, prompt: null, answer: "a tree", images: [`m${id}`] },
				{ kind: "look", at, image: `m${id}`, via: "llm.generate", label: "", call: null },
			);
		} else out.push(...callMoments(id, choice));

		if (tc.draw(gs.booleans())) out.push({ kind: "client", at: at + 1, image: `${at}.jpg` }, { kind: "frame", at: at + 2, image: `f${at}` });
	}

	return out;
}

function shown(list: readonly Step[]): Moment[] {
	const of = (s: CallStep): Moment[] => [s.tool, ...(s.command ? [s.command] : []), ...s.programs.map((p) => p.execution), ...s.looks, ...s.nested.flatMap(of)];

	return list.flatMap((s) => (s.kind === "call" ? of(s) : [s]));
}

test("every moment of the step list shows once, in time order, and frames, client frames and turns are not steps", () => {
	hegel.test((tc) => {
		const r = run(moments(tc)),
			list = steps(r);

		const listed = shown(list),
			expected = r.moments.filter((m) => m.kind !== "frame" && m.kind !== "client" && m.kind !== "turn");

		expect(listed.length).toBe(expected.length);
		expect(new Set(listed)).toEqual(new Set(expected));
		expect(list.map((s) => s.at)).toEqual(list.map((s) => s.at).toSorted((a, b) => a - b));
	});
});

test("a write is marked against the last write of the same file that worked", () => {
	hegel.test((tc) => {
		const r = run(moments(tc)),
			calls = steps(r).flatMap((s) => (s.kind === "call" ? [s, ...s.nested] : []));

		const writes = r.moments.filter((m): m is Tool => m.kind === "tool" && m.name === "write");

		for (const call of calls.filter((c) => c.tool.name === "write")) {
			const before = writes.slice(0, writes.indexOf(call.tool)).findLast((w) => w.ok && pathOf(w) === pathOf(call.tool));

			expect(call.previous).toBe(before ? codeOf(before) : null);
		}
	});
});

test("two steps of one millisecond have a key each, so unfolding one leaves the other folded", () => {
	const at = START + 1;
	const log = { kind: "log", at, execution: null, event: "bot.walk", level: "info" } as const;
	const call = { kind: "llm", at, end: at + 900, name: "ai.generate", alias: "vision", status: "ok", cost: 0, tokens: {}, answer: null, images: [] } as const;

	const keys = steps(
		run([
			{ kind: "event", at, text: "a creeper hit you" },
			{ kind: "event", at, text: "You died." },
			{ ...log, fields: { endedBy: "limit" } },
			{ ...log, fields: { endedBy: "lava" } },
			{ ...call, prompt: "Is the door open?" },
			{ ...call, prompt: "Is it night?" },
		]),
	).map(stepKey);

	expect(new Set(keys).size).toBe(6);
});

test("each step's key is its own and stays the same as the run grows", () => {
	hegel.test((tc) => {
		const all = moments(tc),
			cut = tc.draw(gs.integers({ minValue: 0, maxValue: all.length }));

		const keys = steps(run(all)).map(stepKey),
			earlier = steps(run(all.slice(0, cut))).map(stepKey);

		expect(new Set(keys).size).toBe(keys.length);

		for (const key of earlier) expect(keys).toContain(key);
	});
});
