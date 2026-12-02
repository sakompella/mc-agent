#!/usr/bin/env bun
/**
 * The warm runtime behind the main loop's `act` tool: one execution, kept for the run, that runs each snippet the main loop drops into DIR as `N.json`
 * (`{ code }`, N counting from 1) and answers it on stdout as one JSON line, `{ act: N, ok, result, output, state, ms }`. It writes `{ ready: true }` once it holds control.
 * A snippet is the body of an async function with `mcsdk`, `core`, `bot`, `waitFor`, `state` (the state before it ran, read only when the snippet names `state`, as each read waits for a frame) and `kept` (one object kept across snippets) in scope;
 * a snippet that is one expression answers its value. Its console output is its `output`, not this process's. It ends within a second of its parent ending.
 */
import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { format } from "node:util";
import { mcsdk } from "../src/index.ts";
import type { FairState } from "../src/public.ts";

/** A snippet as its module exports it: run with the scope, it answers its value as text, empty for none. */
type Snippet = (scope: { mcsdk: typeof mcsdk; core: typeof mcsdk.core; bot: typeof mcsdk.bot; waitFor: typeof mcsdk.waitFor; state: FairState | null; kept: object }) => Promise<string>;

/** A line this process writes on stdout. */
type Line = { ready: true } | { act: number; ok: boolean; result: string; output: string; state: string | null; ms: number };

const dir = process.argv[2];

if (dir === undefined) {
	console.error("usage: act.ts DIR");
	process.exit(2);
}

const parent = process.ppid;

// Nothing reads this process's answers once its parent is gone, and its watch would keep it alive for good.
setInterval(() => {
	if (process.ppid !== parent) process.exit(1);
}, 1000).unref();

const { core } = mcsdk;

const kept = {};

let output: string[] = [];

const capture = (...args: unknown[]): void => void output.push(format(...args));

console.log = capture;

console.info = capture;

console.warn = capture;

console.error = capture;

process.on("unhandledRejection", (error) => capture("unhandled rejection:", error));

const answer = (line: Line): void => void process.stdout.write(`${JSON.stringify(line)}\n`);

/** How a module shows its snippet's value: a string as it is, anything else as Bun prints it. */
const SHOW = `const shown = (value) => (value === undefined ? "" : typeof value === "string" ? value : Bun.inspect(value, { depth: 6 }));`;

/** The snippet as a module whose default export runs it: as one expression's value, else as statements. */
const load = async (id: number, code: string): Promise<Snippet> => {
	const params = "{ mcsdk, core, bot, waitFor, state, kept }";
	const expression = `${dir}/${id}-expression.ts`;

	writeFileSync(expression, `${SHOW}\nexport default async (${params}) => shown(await (\n${code}\n));\n`);

	try {
		return (await import(expression)).default;
	} catch {
		const statements = `${dir}/${id}.ts`;

		writeFileSync(statements, `${SHOW}\nexport default async (${params}) => shown(await (async () => {\n${code}\n})());\n`);

		return (await import(statements)).default;
	}
};

const stateNow = async (): Promise<{ state: FairState | null; text: string | null }> => {
	const dump = await core.state();

	return dump.isOk() ? { state: dump.value.state, text: dump.value.text } : { state: null, text: null };
};

const run = async (id: number, code: string): Promise<void> => {
	const start = performance.now();

	output = [];
	let ok = true;
	let result = "";

	try {
		const control = await core.takeControl({ onPreempted: "return" });

		if (control.isErr() || !control.value.held) capture(`control not held: ${control.isErr() ? control.error.kind : "the run is paused"}`);
		const snippet = await load(id, code);
		const state = /\bstate\b/.test(code) ? (await stateNow()).state : null;

		result = await snippet({ mcsdk, core, bot: mcsdk.bot, waitFor: mcsdk.waitFor, state, kept });
	} catch (error) {
		ok = false;
		result = error instanceof Error ? (error.stack ?? error.message) : String(error);
	}

	const ms = Math.round(performance.now() - start);
	const after = await stateNow();

	answer({ act: id, ok, result, output: output.join("\n"), state: after.text, ms });
};

let next = 1;

let running = false;

let woken = false;

/** Runs the snippets that arrived, in order, one at a time; a wake during a run looks again after it. */
const drain = async (): Promise<void> => {
	woken = true;

	if (running) return;
	running = true;

	while (woken) {
		woken = false;

		while (existsSync(`${dir}/${next}.json`)) {
			const id = next++;

			await run(id, JSON.parse(readFileSync(`${dir}/${id}.json`, "utf8")).code);
		}
	}

	running = false;
};

watch(dir, () => void drain());

await core.takeControl({ onPreempted: "return" });

answer({ ready: true });

await drain();
