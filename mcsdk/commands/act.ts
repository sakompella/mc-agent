#!/usr/bin/env bun
/**
 * The warm runtime behind the main loop's `act` tool: one execution, kept for the run, that runs each snippet the main loop drops into DIR as `N.json`
 * (`{ code, stateAfter }`, N counting from 1) and answers it on stdout as one JSON line, `{ act: N, ok, result, output, state, ms }`, `state` the state text after it with
 * `stateAfter` and null without, as each read waits for a fresh frame. It writes `{ ready: true }` once it holds control.
 * A snippet is the body of an async function with `mcsdk`, `core`, `bot`, `waitFor`, `state` (the state before it ran, read only when the snippet uses the variable `state`) and `kept` (one object kept across snippets) in scope;
 * a snippet that is one expression answers its value. Its console output is its `output`, not this process's. It ends within a second of its parent ending.
 */
import { existsSync, readFileSync, watch } from "node:fs";
import { format } from "node:util";
import { mcsdk } from "../src/index.ts";
import type { FairState } from "../src/public.ts";

/** A snippet's compiled function: run with the scope, it answers the snippet's value as text, empty for none. */
type Snippet = (scope: { mcsdk: typeof mcsdk; core: typeof mcsdk.core; bot: typeof mcsdk.bot; waitFor: typeof mcsdk.waitFor; kept: object }) => Promise<string>;

/** A compiled snippet: whether it reads `state`, and its function given the state before it ran. */
type Compiled = { readsState: boolean; make: (state: FairState | null) => Snippet };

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

/** How a snippet shows its value: a string as it is, anything else as Bun prints it. */
const SHOW = `(value) => (value === undefined ? "" : typeof value === "string" ? value : Bun.inspect(value, { depth: 6 }))`;

/** What the transpiler puts for a snippet's free `state`, so the compiled code shows whether the snippet reads it; a local or a property named `state` stays as it is. */
const STATE = "__lamoState";

const transpiler = new Bun.Transpiler({ loader: "ts", deadCodeElimination: false, define: { state: STATE } });

const PARAMS = "{ mcsdk, core, bot, waitFor, kept }";

/** The line of a transpile message in the snippet, which starts on the wrappers' second line. */
const located = (message: BuildMessage): string => (message.position === null ? message.message : `${message.message} (line ${message.position.line - 1}: ${message.position.lineText.trim()})`);

/** The snippet compiled once, in this process, with no module of its own: as one expression's value, else as statements. */
const compile = (code: string): Compiled => {
	const js = (() => {
		try {
			return transpiler.transformSync(`(async (${PARAMS}) => shown(await (\n${code}\n)))`);
		} catch {
			try {
				return transpiler.transformSync(`(async (${PARAMS}) => shown(await (async () => {\n${code}\n})()))`);
			} catch (error) {
				if (error instanceof BuildMessage) throw new SyntaxError(located(error));

				if (error instanceof AggregateError) throw new SyntaxError(error.errors.map((message) => (message instanceof BuildMessage ? located(message) : String(message))).join("\n"));
				throw error;
			}
		}
	})();

	// SAFETY: `js` is one async arrow function of the scope, as the wrappers above write it, which answers `shown`'s text.
	return { readsState: js.includes(STATE), make: new Function(STATE, `const shown = ${SHOW};\nreturn ${js}`) as Compiled["make"] };
};

const stateNow = async (): Promise<{ state: FairState | null; text: string | null }> => {
	const dump = await core.state();

	return dump.isOk() ? { state: dump.value.state, text: dump.value.text } : { state: null, text: null };
};

/** Runs snippet `id` and answers it, with the state after it when `stateAfter`. */
const run = async (id: number, code: string, stateAfter: boolean): Promise<void> => {
	const start = performance.now();

	output = [];
	let ok = true;
	let result = "";

	try {
		const control = await core.takeControl({ onPreempted: "return" });

		if (control.isErr() || !control.value.held) capture(`control not held: ${control.isErr() ? control.error.kind : "the run is paused"}`);
		const snippet = compile(code);
		const state = snippet.readsState ? (await stateNow()).state : null;

		result = await snippet.make(state)({ mcsdk, core, bot: mcsdk.bot, waitFor: mcsdk.waitFor, kept });
	} catch (error) {
		ok = false;
		result = error instanceof Error ? (error.stack ?? error.message) : String(error);
	}

	const ms = Math.round(performance.now() - start);
	answer({ act: id, ok, result, output: output.join("\n"), state: stateAfter ? (await stateNow()).text : null, ms });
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

			const { code, stateAfter } = JSON.parse(readFileSync(`${dir}/${id}.json`, "utf8"));

			await run(id, code, stateAfter === true);
		}
	}

	running = false;
};

watch(dir, () => void drain());

await core.takeControl({ onPreempted: "return" });

answer({ ready: true });

await drain();
