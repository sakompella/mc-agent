import type { Schema } from "effect";
import type { Moment, Run } from "../wire.ts";

type Json = Schema.Json;

export type Kind = Moment["kind"];

export type MomentOf<K extends Kind> = Extract<Moment, { readonly kind: K }>;

type Tool = MomentOf<"tool">;

type Execution = MomentOf<"execution">;

type Look = MomentOf<"look">;

/** A program a bash command ran, with the source of the program's previous run, which its new lines are marked against. */
export interface Program {
	execution: Execution;
	previous: string | null;
}

/** A tool call with what it led to: its code and the code it revises, the command it started, the programs that command ran, the images it showed the model, and for `parallel` the calls it made. */
export interface CallStep {
	kind: "call";
	at: number;
	tool: Tool;
	code: string | null;
	previous: string | null;
	command: MomentOf<"bash"> | null;
	programs: readonly Program[];
	looks: readonly Look[];
	nested: readonly CallStep[];
}

/** One row of the step list, in time order. Moments no tool call claims stand alone: a look sent by a model call from code, a program or command no call started. */
export type Step = CallStep | MomentOf<"event" | "words" | "look" | "llm" | "log" | "execution" | "bash">;

const isRecord = (value: Json | undefined): value is Schema.JsonObject => value instanceof Object && !Array.isArray(value);

const text = (value: Json | undefined): string => (value == null || value instanceof Object ? "" : String(value));

/** The code a call carries: a command, a program, a file's content or an edit's replacements; null for a call with none. */
export function codeOf(tool: Tool): string | null {
	const args = isRecord(tool.args) ? tool.args : {};

	if (tool.name === "edit") {
		const edits = Array.isArray(args.edits) ? args.edits : [args];

		return edits.map((edit) => (isRecord(edit) ? `- ${text(edit.oldText)}\n+ ${text(edit.newText)}` : "")).join("\n\n");
	}

	const found = [args.command, args.content].find((value) => value != null && !(value instanceof Object));

	return found === undefined ? null : text(found);
}

export const pathOf = (tool: Tool): string => (isRecord(tool.args) ? text(tool.args.path) : "");

const group = <T, K>(items: readonly T[], keyOf: (item: T) => K | null | undefined): Map<K, T[]> => {
	const groups = new Map<K, T[]>();

	for (const item of items) {
		const key = keyOf(item);

		if (key != null) groups.set(key, [...(groups.get(key) ?? []), item]);
	}

	return groups;
};

export function steps(r: Run): Step[] {
	const tools = r.moments.filter((m): m is Tool => m.kind === "tool");
	const ids = new Set(tools.map((t) => t.id));
	const commands = new Map(r.moments.flatMap((m) => (m.kind === "bash" ? [[m.id, m] as const] : [])));
	const started = new Set(tools.flatMap((t) => t.bash ?? []));
	const nested = group(tools, (t) => t.batch);

	const looks = group(
		r.moments.filter((m): m is Look => m.kind === "look" && m.call != null && ids.has(m.call)),
		(m) => m.call,
	);

	const executions = r.moments.filter((m): m is Execution => m.kind === "execution");

	const programs = group(
		executions.map((execution, i): Program => ({ execution, previous: executions.slice(0, i).findLast((x) => x.program === execution.program && x.source != null)?.source ?? null })),
		(p) => p.execution.bash,
	);

	const earlier: Tool[] = [];

	const call = (tool: Tool): CallStep => {
		const code = codeOf(tool);
		const revised = earlier.findLast((t) => t.name === tool.name && pathOf(t) === pathOf(tool) && t.ok);
		earlier.push(tool);

		return {
			kind: "call",
			at: tool.at,
			tool,
			code,
			previous: revised ? codeOf(revised) : null,
			command: tool.bash == null ? null : (commands.get(tool.bash) ?? null),
			programs: tool.bash == null ? [] : (programs.get(tool.bash) ?? []),
			looks: looks.get(tool.id) ?? [],
			nested: (nested.get(tool.id) ?? []).map(call),
		};
	};

	const step = (m: Moment): Step | null => {
		switch (m.kind) {
			case "tool":
				return m.batch == null ? call(m) : null;
			case "look":
				return m.call != null && ids.has(m.call) ? null : m;
			case "execution":
				return m.bash != null && started.has(m.bash) ? null : m;
			case "bash":
				return started.has(m.id) ? null : m;
			case "event":
			case "words":
			case "llm":
			case "log":
				return m;
			case "frame":
			case "client":
			case "turn":
			case "compaction":
				return null;
		}
	};

	return r.moments.flatMap((m) => step(m) ?? []);
}

/** A step's name that stays the same as the run grows, so the page keeps what was unfolded when it draws the steps again. */
export function stepKey(s: Step): string {
	switch (s.kind) {
		case "call":
			return `call:${s.tool.id}`;
		case "execution":
			return `program:${s.execution}`;
		case "bash":
			return `bash:${s.id}`;
		case "look":
			return `look:${s.at}:${s.image}`;
		// Several of these can come in one millisecond, so the time alone does not name one.
		case "event":
		case "words":
			return `${s.kind}:${s.at}:${s.text.slice(0, 80)}`;
		case "llm":
			return `llm:${s.at}:${s.name}:${(s.prompt ?? "").slice(0, 80)}`;
		case "log":
			return `log:${s.at}:${s.event}:${JSON.stringify(s.fields).slice(0, 80)}`;
	}
}
