import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord";
import type { AssistantMessage, Message, Models } from "@earendil-works/pi-ai";
import { createRegistry, defineDoc, defineExtension, defineTool, GenerationTask, Harness, hook, type ModelRef, type Storage, type ToolExecutionResult, ToolTask } from "@earendil-works/pi-durable";
import { Result } from "better-result";
import { writeFileSync } from "node:fs";
import { type Static, type TSchema, Type } from "typebox";
import { DEFAULT_COMPACTION, piPolicy } from "../../agent-ts/src/compaction.ts";
import type { GameEvent } from "../../mcsdk/src/events.ts";
import type { JobRecord, JobStatus } from "./jobs.ts";
import type { Runtime } from "./runtime.ts";
import { type Json, spanId } from "./trace.ts";

/** The main loop's tools. A model API allows no dots in a tool name, so `repl.eval` is `repl_eval`, and so on. */
export const TOOL_NAMES = ["repl_eval", "program_run", "program_status", "program_cancel", "papercut", "say"] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/**
 * The tool policy of one conversation: the tools disabled in it. A disabled tool stays in the conversation's tool list, and a call of it
 * returns `ToolDisabled` and does nothing. A fork starts with the policy of the conversation it forks.
 */
export const ToolPolicy = defineDoc<{ disabled: ToolName[] }>({ kind: "lamo.tool-policy", version: 1, scope: "conversation", history: "latest", fork: "current", initial: () => ({ disabled: [] }) });

/** The longest tool result the model gets, in characters. A longer one is cut, and the result says how much was cut. */
export const MAX_RESULT_CHARS = 20_000;

/** What reaches the main conversation as an event while it works: a message from the user, a chat message from the game, or the end of a job. */
export type MainLoopEvent = { kind: "user"; text: string } | { kind: "chat"; event: Extract<GameEvent, { kind: "chat" }> } | { kind: "job-ended"; record: JobRecord };

const eventText = (event: MainLoopEvent): string => {
	switch (event.kind) {
		case "user":
			return `User message: ${event.text}`;
		case "chat":
			return `Chat from ${event.event.sender ?? "the server"}: ${event.event.text}`;
		case "job-ended": {
			const { record } = event;

			return `Job ${record.job} (${record.program}) ended: ${record.state}. ${record.endReason ?? ""}`.trim();
		}
	}
};

/** One id per event, so an event submitted twice goes into the conversation once. */
const requestIdOf = (event: MainLoopEvent, n: number): string => (event.kind === "chat" ? `chat-${event.event.seq}` : event.kind === "job-ended" ? `job-ended-${event.record.job}` : `user-${n}`);

const clip = (text: string): string => (text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}\n[${text.length - MAX_RESULT_CHARS} more characters cut]`);

const json = <T,>(value: T): string => JSON.stringify(value, null, 1);

/** What the model gets of a job: its record, and its output and log lines so far. */
const statusText = ({ record, stdout, stderr, log }: JobStatus): string => json({ record, stdout, stderr, log: log.map((line) => ({ event: line.name, fields: line.attrs, at: line.start })) });

/**
 * The system prompt: what the agent can do, and nothing on how to do it well (ADR-0042). The tools describe themselves; this names the
 * sandbox, the SDK, its documentation, the workspace, the model aliases and the events.
 */
export const systemPrompt = (options: { player: string | null; aliases: Readonly<Record<string, { kind: "llm" | "decision" }>> }): string => {
	const aliases = Object.entries(options.aliases);
	const named = (kind: "llm" | "decision") => aliases.filter(([, alias]) => alias.kind === kind).map(([name]) => name).join(", ") || "none";

	return [
		`You are a player in Minecraft${options.player === null ? "" : `, named ${options.player}`}. You act in the game by writing and running TypeScript.`,
		"Your code runs in a sandbox with no network. It imports one package as one object: `import { mcsdk } from \"mcsdk\"`. Its documentation is at /docs in the sandbox: README.md, and the package's declarations with their doc comments in api/. Code can read them.",
		"The workspace is /work. What you write there stays for the whole run. REPL imports resolve as from a file in /work, and programs are .ts files there.",
		`Model aliases for mcsdk.llm.generate: ${named("llm")}. For mcsdk.decision.query: ${named("decision")}.`,
		"While you work, events arrive as user messages: messages from the user, chat messages from the game, and the end of each job.",
		`A tool result longer than ${MAX_RESULT_CHARS} characters is cut.`,
	].join("\n\n");
};

/** What a tool call answers: the text the model gets, whether it went well, and the attributes of its trace span. */
type ToolDone = { text: string; ok: boolean; attrs?: Record<string, Json> };

export type MainLoopOptions = {
	runtime: Runtime;
	storage: Storage;
	models: Models;
	model: ModelRef;
	/** The alias the model was chosen by, for the trace. */
	alias: string;
	instructions: string;
	/** The tools disabled in the main conversation. */
	disabled: readonly ToolName[];
};

export type MainLoop = {
	/** Puts an event into the main conversation. It steers a run in progress, or starts one. */
	deliver(event: MainLoopEvent): Promise<void>;
	/** Stops the event intake and the conversation, cancelling an evaluation it runs, and writes the conversation's text export into the records. */
	stop(): Promise<void>;
};

/** One line of the text export per message, in order. */
const exportLines = (message: Message): string[] => {
	if (message.role === "user") return [`[user] ${!Array.isArray(message.content) ? message.content : message.content.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join(" ")}`];

	if (message.role === "toolResult") return [`[result ${message.toolName}${message.isError ? ", error" : ""}] ${message.content.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join(" ")}`];

	if (message.role !== "assistant") return [];

	return message.content.map((block) => (block.type === "text" ? `[assistant] ${block.text}` : block.type === "thinking" ? `[thinking] ${block.thinking}` : `[call ${block.name}] ${JSON.stringify(block.arguments)}`));
};

/**
 * The programming agent's main loop (ADR-0042): one durable pi-durable conversation whose tools run code in the runtime's REPL and jobs.
 * User messages, chat from the game and job ends are put into it as events while jobs run. A before-tool hook applies the conversation's tool policy.
 * Every reply is a `turn` line of the trace and every tool call a `tool-call` line under it; an evaluation or a job hangs under the call that started it.
 */
export const openMainLoop = async (options: MainLoopOptions): Promise<MainLoop> => {
	const { runtime } = options;
	let turn: string | null = null;
	let delivered = 0;

	/** Runs one tool call as a span under the current turn, and traces it with its status. A call that throws is an error result. */
	const traced = async (tool: ToolName, run: (span: string) => Promise<ToolDone>): Promise<ToolExecutionResult> => {
		const span = spanId();
		const start = new Date().toISOString();
		const parent = turn;
		const done = (await Result.tryPromise(() => run(span))).match({ ok: (value): ToolDone => value, err: ({ message }): ToolDone => ({ text: message, ok: false, attrs: { error: message } }) });

		await runtime.trace({ execution: null, span, parent, kind: "tool-call", name: tool, start, end: new Date().toISOString(), status: done.ok ? "ok" : "error", attrs: done.attrs ?? {} });

		return { content: [{ type: "text", text: clip(done.text) }], isError: !done.ok };
	};

	const tool = <P extends TSchema>(name: ToolName, description: string, parameters: P, run: (args: Static<P>, span: string, context: Context) => Promise<ToolDone>) =>
		defineTool({ name, description, parameters, execute: (args: Static<P>, _api, context) => traced(name, (span) => run(args, span, context)) });

	const deliver = async (event: MainLoopEvent): Promise<void> => {
		await root.submit({ type: "input", content: eventText(event), whenBusy: "steer", requestId: requestIdOf(event, ++delivered) }, context);
	};

	const tools = [
		tool(
			"repl_eval",
			"Evaluates TypeScript in the persistent REPL in the sandbox; what an evaluation declares stays for the next. `await` and `import` work. Returns { ok, result (the last expression as JSON), logs, error, elapsedMs, activeActions }. Only one evaluation runs at a time: another is refused unless it supersedes the running one. An evaluation holds control of the player only with takeControl, which preempts a job that holds it, until the next evaluation starts.",
			Type.Object({ code: Type.String({ minLength: 1 }), timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 600_000, description: "default 30000" })), takeControl: Type.Optional(Type.Boolean({ description: "default false" })), supersede: Type.Optional(Type.Boolean({ description: "default false" })) }),
			async (args, span, { abortSignal }) => {
				const cancel = () => void runtime.repl.cancel();

				abortSignal?.addEventListener("abort", cancel);
				const answered = await runtime.repl.eval({ code: args.code, timeoutMs: args.timeoutMs ?? 30_000, takeControl: args.takeControl ?? false, supersede: args.supersede ?? false, startedBy: span }).finally(() => abortSignal?.removeEventListener("abort", cancel));

				return answered.isOk() ? { text: json(answered.value), ok: true, attrs: { ok: answered.value.ok, error: answered.value.error?.kind ?? null } } : { text: answered.error.message, ok: false };
			},
		),
		tool(
			"program_run",
			"Starts a program, a .ts file in the workspace, as a job in its own process, and returns its id at once. The job gets args as JSON in process.argv[2]. With takeControl (the default) it takes control of the player and preempts the holder. A job ends finished, failed, cancelled, preempted, crashed or timed-out (past timeLimitMs); its end arrives as an event.",
			Type.Object({ program: Type.String({ minLength: 1 }), args: Type.Optional(Type.Unknown()), takeControl: Type.Optional(Type.Boolean({ description: "default true" })), timeLimitMs: Type.Optional(Type.Integer({ minimum: 1 })) }),
			async (args, span) => {
				// SAFETY: the arguments came from the model's JSON tool call, so `args` is JSON.
				const started = await runtime.program.run({ program: args.program, args: (args.args ?? null) as JobRecord["args"], takeControl: args.takeControl ?? true, timeLimitMs: args.timeLimitMs ?? null, startedBy: span });

				if (started.isErr()) return { text: started.error.message, ok: false };
				const { job } = started.value;

				void runtime.program.ended(job)?.then((record) => deliver({ kind: "job-ended", record }));

				return { text: json({ job }), ok: true, attrs: { job } };
			},
		),
		tool("program_status", "A job's record, with its stdout, stderr and log lines so far.", Type.Object({ job: Type.String({ minLength: 1 }) }), async (args) => {
			const status = runtime.program.status(args.job);

			return status === null ? { text: `no job ${args.job}`, ok: false } : { text: statusText(status), ok: true, attrs: { job: args.job } };
		}),
		tool(
			"program_cancel",
			"Ends a job: its control is revoked first, then its process ends. reason cancel (the default) ends it as cancelled, preempt as preempted. Returns its final record.",
			Type.Object({ job: Type.String({ minLength: 1 }), reason: Type.Optional(Type.Union([Type.Literal("cancel"), Type.Literal("preempt")])) }),
			async (args) => {
				const record = await runtime.program.cancel(args.job, args.reason ?? "cancel");

				return record === null ? { text: `no job ${args.job}`, ok: false } : { text: json(record), ok: true, attrs: { job: args.job, state: record.state } };
			},
		),
		tool(
			"papercut",
			"Files a PaperCut report for the user: something in the SDK or the harness got in your way (a confusing interface, a missing affordance, a suspected bug). It is stamped with the run and where you were. You cannot read reports back.",
			Type.Object({ summary: Type.String({ minLength: 1, maxLength: 500 }), expected: Type.String({ minLength: 1, maxLength: 4000 }), happened: Type.String({ minLength: 1, maxLength: 4000 }), reproduce: Type.Optional(Type.String({ maxLength: 8000 })) }),
			async (args, span) => {
				await runtime.papercut({ summary: args.summary, expected: args.expected, happened: args.happened, reproduce: args.reproduce ?? null }, { execution: null, span: spanId(), parent: span });

				return { text: "recorded", ok: true };
			},
		),
		tool("say", "Sends one chat message as the player. It needs no control. Returns that the input was applied, or a plumbing error.", Type.Object({ text: Type.String({ minLength: 1, maxLength: 256 }) }), async (args, span) => {
			const said = await runtime.say(args.text, span);

			return said.isOk() ? { text: json(said.value), ok: said.value.ok } : { text: said.error.message, ok: false };
		}),
	];

	const registry = createRegistry();

	registry.install(
		defineExtension({
			name: "programming-agent",
			tools,
			hooks: [
				hook(ToolTask, {
					beforeTool: async (call, api) => {
						const policy = await api.snapshot(ToolPolicy, api.conversationId, context);

						if (!(policy?.disabled ?? []).some((name) => name === call.name)) return undefined;
						const at = new Date().toISOString();

						await runtime.trace({ execution: null, span: spanId(), parent: turn, kind: "tool-call", name: call.name, start: at, end: at, status: "refused", attrs: { error: "ToolDisabled" } });

						return { block: `ToolDisabled: ${call.name} is disabled in this conversation` };
					},
				}),
				hook(GenerationTask, {
					afterResponse: async (message: AssistantMessage) => {
						const end = new Date();

						turn = spanId();
						await runtime.trace({
							execution: null,
							span: turn,
							parent: null,
							kind: "turn",
							name: "main",
							start: new Date(end.getTime() - (message.durationMs ?? 0)).toISOString(),
							end: end.toISOString(),
							status: message.stopReason === "error" || message.stopReason === "aborted" ? "error" : "ok",
							attrs: { alias: options.alias, model: message.model, stopReason: message.stopReason, latencyMs: message.durationMs ?? null, tokens: { input: message.usage.input, output: message.usage.output, cacheRead: message.usage.cacheRead, cacheWrite: message.usage.cacheWrite }, cost: message.usage.cost.total, toolCalls: message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : [])) },
						});
					},
				}),
			],
		}),
	);

	const harness = await Harness.open(options.storage, { models: options.models, registry, settings: { compaction: piPolicy(DEFAULT_COMPACTION), toolExecution: "sequential" } }, context);
	const root = await harness.root(context, { agent: { model: options.model, thinkingLevel: "medium", instructions: options.instructions } });

	await root.commit(async (tx) => {
		(await tx.doc(ToolPolicy, root.id)).disabled = [...options.disabled];
	}, context);

	let reading = true;
	const head = await runtime.events.read(null, 0);

	/** Chat from others reaches the conversation as it arrives; the player's own chat does not. */
	const readChat = async (): Promise<void> => {
		let cursor = head.cursor;

		while (reading) {
			const batch = await runtime.events.read(cursor, 1000);

			cursor = batch.cursor;

			for (const event of batch.events) if (reading && event.kind === "chat" && !event.own) await deliver({ kind: "chat", event });
		}
	};

	const intake = readChat();

	return {
		deliver,
		stop: async () => {
			reading = false;
			await intake;
			await root.abort(context);
			const view = await root.context(context);

			writeFileSync(runtime.layout.conversation, `${view.entries.flatMap((entry) => (entry.model ?? []).flatMap(exportLines)).join("\n")}\n`, { mode: 0o600 });
			await harness.close(context);
		},
	};
};
