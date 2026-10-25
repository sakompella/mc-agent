import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Context, JsonValue } from "@earendil-works/chord";
import type { AssistantMessage, ImageContent, Message, Models } from "@earendil-works/pi-ai";
import { type CompactionPolicy, createRegistry, defineDoc, defineExtension, defineTool, GenerationTask, Harness, hook, type ModelRef, type Storage, type ConversationId, type ToolExecutionApi, type ToolExecutionResult, ToolTask } from "@earendil-works/pi-durable";
import { Result } from "better-result";
import { writeFileSync } from "node:fs";
import { Value } from "typebox/value";
import { type Static, type TSchema, Type } from "typebox";
import type { GameEvent } from "../../mcsdk/src/events.ts";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { BASH_WAIT_MS, type EndedBash, endedText, openBashCommands } from "./bash.ts";
import type { JobRecord, JobStatus } from "./jobs.ts";
import type { ForkTask } from "./fork.ts";
import type { Death } from "./respawn.ts";
import type { Runtime } from "./runtime.ts";
import { type Json, spanId } from "./trace.ts";
import type { ToolName } from "./tool-names.ts";

export { TOOL_NAMES, type ToolName } from "./tool-names.ts";

/**
 * The tool policy of one conversation: the tools disabled in it. A disabled tool stays in the conversation's tool list, and a call of it
 * returns `ToolDisabled` and does nothing. A fork starts with the policy of the conversation it forks.
 */
export const ToolPolicy = defineDoc<{ disabled: ToolName[] }>({ kind: "lamo.tool-policy", version: 1, scope: "conversation", history: "latest", fork: "current", initial: () => ({ disabled: [] }), checkpointWhen: () => false });

/** pi-durable's compaction thresholds for the main conversation, sized for a 1M-token window. */
const COMPACTION: CompactionPolicy = { enabled: true, reserveTokens: 64_000, keepRecentTokens: 40_000, backgroundTokens: 120_000 };

/** The longest tool result the model gets, in characters. A longer one is cut, and the result says how much was cut. */
export const MAX_RESULT_CHARS = 20_000;

const PARALLEL_CONTENT = Type.Union([Type.Object({ type: Type.Literal("text"), text: Type.String() }), Type.Object({ type: Type.Literal("image"), mimeType: Type.Union([Type.Literal("image/png"), Type.Literal("image/jpeg"), Type.Literal("image/gif"), Type.Literal("image/webp")]), data: Type.String() })]);

/** What reaches the main conversation as an event while it works: a message from the user, a chat message from the game, the end of a job or of a bash command that answered `running`, a restart of the sandbox environment, or a death. */
export type MainLoopEvent = { kind: "user"; text: string } | { kind: "chat"; event: Extract<GameEvent, { kind: "chat" }> } | { kind: "job-ended"; record: JobRecord } | { kind: "bash-ended"; record: EndedBash } | { kind: "env-restarted"; restart: number } | { kind: "death"; death: Death };

const deathText = ({ frame, respawn }: Death): string => {
	const seen = frame === null ? "You died. No frame of the death screen was kept." : `You died. The death screen is frame ${frame}; view_image shows it.`;

	const pressed = respawn === null ? "Auto-respawn is off: the death screen stays until your code presses respawn." : respawn.ok ? "The runtime pressed respawn." : `The runtime's respawn press failed: ${respawn.error.kind}.`;

	return `${seen} ${pressed}`;
};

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

		case "bash-ended":
			return `bash ${event.record.id} ended: ${endedText(event.record)}`;
		case "env-restarted":
			return "The sandbox environment had ended, and a fresh one started: every process that ran in it was killed. /work is kept.";
		case "death":
			return deathText(event.death);
	}
};

/** One id per event, so an event submitted twice goes into the conversation once. */
const requestIdOf = (event: MainLoopEvent, n: number): string => (event.kind === "chat" ? `chat-${event.event.seq}` : event.kind === "job-ended" ? `job-ended-${event.record.job}` : event.kind === "bash-ended" ? `bash-${event.record.id}` : event.kind === "env-restarted" ? `env-restarted-${event.restart}` : event.kind === "death" ? `death-${event.death.seq}` : `user-${n}`);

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
		"While you work, events arrive as user messages: messages from the user, chat messages from the game, the end of each job and of each bash command that answered running, a restart of the sandbox environment, and each death.",
		`Each individual call's result text is cut at ${MAX_RESULT_CHARS} characters. A parallel result combines those bounded results.`,
	].join("\n\n");
};

/** What a tool call answers: the text the model gets and the images after it, whether it went well, and the attributes of its trace span. */
type ToolDone = { text: string; images?: ImageContent[]; ok: boolean; attrs?: Record<string, Json> };

/** A sandbox environment that says whether it has ended: its container crashed or was cleaned up. */
export type SandboxEnv = ExecutionEnv & { readonly closed: boolean };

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
	/** Starts the main conversation's sandbox environment, where `bash` runs: at open, and again at the next use after one ended. `stop` cleans up the newest. */
	startEnv: () => Promise<SandboxEnv>;
	/** How long `bash` waits before it answers `running`; `BASH_WAIT_MS` unless given. */
	bashWaitMs?: number;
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
 * User messages, chat from the game, job ends and deaths are put into it as events while jobs run. A before-tool hook applies the conversation's tool policy.
 * Every reply is a `turn` line of the trace and every tool call a `tool-call` line under it; an evaluation or a job hangs under the call that started it.
 */
export const openMainLoop = async (options: MainLoopOptions): Promise<MainLoop> => {
	const { runtime } = options;
	let turn: string | null = null;
	const forkTurns = new Map<ConversationId, string>();
	const forkRepls = new Map<ConversationId, Runtime["repl"]>();
	let delivered = 0;
	const forkTasks = new Map<ConversationId, ForkTask>();
	const activeForks = new Set<Promise<void>>();
	const forkConversations = new Set<Awaited<ReturnType<Harness["root"]>>>();

	/** Runs one tool call as a span under the current turn, and traces it with its status. A call that throws is an error result. */
	const traced = async (tool: ToolName, run: (span: string) => Promise<ToolDone>, conversation: ConversationId): Promise<ToolExecutionResult> => {
		const span = spanId();
		const start = new Date().toISOString();
		const parent = forkTurns.get(conversation) ?? turn;
		const done = (await Result.tryPromise(() => run(span))).match({ ok: (value): ToolDone => value, err: ({ message }): ToolDone => ({ text: message, ok: false, attrs: { error: message } }) });

		await runtime.trace({ execution: null, span, parent, kind: "tool-call", name: tool, start, end: new Date().toISOString(), status: done.ok ? "ok" : "error", attrs: done.attrs ?? {} });

		return { output: [{ type: "text", text: clip(done.text) }, ...(done.images ?? [])], isError: !done.ok };
	};

	const tool = <P extends TSchema>(name: ToolName, description: string, parameters: P, run: (args: Static<P>, span: string, context: Context, api: ToolExecutionApi) => Promise<ToolDone>) =>
		defineTool({ name, description, parameters, execute: (args: Static<P>, api, context) => traced(name, (span) => run(args, span, context, api), api.conversationId) });

	let open = true;

	/** Puts an event into the conversation unless the loop is stopping; answers whether it did. */
	const submit = async (event: MainLoopEvent): Promise<boolean> => {
		if (!open) return false;
		await root.submit({ type: "input", content: eventText(event), whenBusy: "steer", requestId: requestIdOf(event, ++delivered) }, context);

		return true;
	};

	const deliver = async (event: MainLoopEvent): Promise<void> => void (await submit(event));

	let env = await options.startEnv();
	let restarts = 0;
	let restarting: Promise<SandboxEnv> | null = null;

	/** The live environment; one that ended is replaced by a fresh one, once however many calls ask, and the conversation is told. */
	const currentEnv = (): SandboxEnv | Promise<SandboxEnv> => {
		if (!env.closed) return env;

		restarting ??= options
			.startEnv()
			.then((fresh) => {
				env = fresh;
				void deliver({ kind: "env-restarted", restart: ++restarts });

				return fresh;
			})
			.finally(() => {
				restarting = null;
			});

		return restarting;
	};

	const bash = openBashCommands({ records: runtime.layout.bash, waitMs: options.bashWaitMs ?? BASH_WAIT_MS, trace: runtime.trace, ended: (record) => submit({ kind: "bash-ended", record }) });
	const waitS = (options.bashWaitMs ?? BASH_WAIT_MS) / 1000;

	const parallelTool = defineTool({
		name: "parallel",
		description: "Runs up to 64 tool calls at once and returns every result in call order, with images and errors kept per call.",
		callers: ["model"],
		parameters: Type.Object({ tool_uses: Type.Array(Type.Object({ recipient_name: Type.String(), parameters: Type.Unsafe<Record<string, JsonValue>>({ type: "object", additionalProperties: true }) }), { maxItems: 64 }) }),
		execute: async ({ tool_uses }, api, context) => {
			const start = new Date().toISOString();
			let ok = false;

			try {
				const results = await Promise.all(tool_uses.map(({ recipient_name, parameters }) => api.executeTool(recipient_name, parameters, context)));

				ok = results.every((result) => !result.isError);

				return {
					output: results.flatMap((result, i) => {
						const value = result.structuredOutput;
						const blocks = Value.Check(Type.Array(PARALLEL_CONTENT), value) ? value : Value.Check(PARALLEL_CONTENT, value) ? [value] : [{ type: "text" as const, text: Value.Check(Type.String(), value) ? value : json(value ?? result.diagnostics) }];

						return [{ type: "text" as const, text: `[${i}] ${tool_uses[i]?.recipient_name}${result.isError ? " (error)" : ""}\n` }, ...blocks];
					}),
					isError: !ok,
				};
			} finally {
				await runtime.trace({ execution: null, span: spanId(), parent: forkTurns.get(api.conversationId) ?? turn, kind: "tool-call", name: "parallel", start, end: new Date().toISOString(), status: ok ? "ok" : "error", attrs: {} });
			}
		},
	});

	const tools = [
		parallelTool,
		tool(
			"bash",
			`Runs a bash command in /work in the sandbox and waits up to ${waitS} s. A command that ends by then answers with its exit code and the tail of its output. One still running answers \`running, id N\`, and its end (exit code and output tail) arrives later as a message. \`async: true\` answers \`running, id N\` at once. A command's whole output goes to /work/.bash/N.log, which you can read while it runs. A command owns every process it starts: whatever it leaves running when it ends is killed, so start long-running work as its own command with \`async: true\`, not with \`&\`. Stop a command with kill or pkill. \`timeout\` (seconds) ends the command after that long.`,
			Type.Object({ command: Type.String({ minLength: 1, description: "Bash command to execute" }), timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Timeout in seconds (optional, no default timeout)" })), async: Type.Optional(Type.Boolean({ description: "default false" })) }),
			async (args, span, { abortSignal }, api) => {
				if (api.env === undefined) return { text: "No execution environment in this conversation", ok: false };
				const answer = await bash.run(args, span, api.env, abortSignal);
				const { record } = answer;

				if (answer.kind === "running") return { text: `running, id ${record.id}. Output so far is in ${record.log}; its end arrives as a message.`, ok: true, attrs: { bash: record.id, running: true } };
				const { status } = answer.record.end;

				return { text: endedText(answer.record), ok: status.kind === "exited" && status.code === 0, attrs: { bash: record.id, running: false } };
			},
		),
		tool(
			"repl_eval",
			"Evaluates TypeScript in the persistent REPL in the sandbox; what an evaluation declares stays for the next. `await` and `import` work. Returns { ok, result (the last expression as JSON), logs, error, elapsedMs, activeActions }. Only one evaluation runs at a time: another is refused unless it supersedes the running one. An evaluation holds control of the player only with takeControl, which preempts a job that holds it, until the next evaluation starts.",
			Type.Object({ code: Type.String({ minLength: 1 }), timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 600_000, description: "default 30000" })), takeControl: Type.Optional(Type.Boolean({ description: "default false" })), supersede: Type.Optional(Type.Boolean({ description: "default false" })) }),
			async (args, span, { abortSignal }, api) => {
				const repl = forkRepls.get(api.conversationId) ?? runtime.repl;
				const cancel = () => void repl.cancel();

				abortSignal?.addEventListener("abort", cancel);
				const answered = await repl.eval({ code: args.code, timeoutMs: args.timeoutMs ?? 30_000, takeControl: args.takeControl ?? false, supersede: args.supersede ?? false, startedBy: span }).finally(() => abortSignal?.removeEventListener("abort", cancel));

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
		tool(
			"view_image",
			"Shows you one image: a PNG or JPEG file in the workspace (path, relative to /work or absolute below it, at most 3 MiB) or one of the run's 128 newest frames (frame, the frame id of an observation). Give exactly one of path and frame.",
			Type.Object({ path: Type.Optional(Type.String({ minLength: 1 })), frame: Type.Optional(Type.String({ minLength: 1 })) }),
			async (args): Promise<ToolDone> => {
				const ref = args.path === undefined ? args.frame : args.frame === undefined ? { path: args.path } : undefined;

				if (ref === undefined) return { text: "BadArgument: give exactly one of path and frame", ok: false };
				const image = await runtime.image(ref);

				if (image.isErr()) return { text: `${image.error.code === "unknown-frame" ? "UnknownFrame" : `BadImage (${image.error.reason})`}: ${image.error.message}`, ok: false, attrs: { error: image.error.reason ?? image.error.code } };
				const { mimeType, data, blob } = image.value;

				return { text: args.path ?? `frame ${args.frame}`, images: [{ type: "image", mimeType, data }], ok: true, attrs: { blob, mimeType } };
			},
		),
		tool("say", "Sends one chat message as the player. It needs no control. Returns that the input was applied, or a plumbing error.", Type.Object({ text: Type.String({ minLength: 1, maxLength: 256 }) }), async (args, span) => {
			const said = await runtime.say(args.text, span);

			return said.isOk() ? { text: json(said.value), ok: said.value.ok } : { text: said.error.message, ok: false };
		}),
	];

	const answerTool = defineTool({
		name: "fork_answer",
		callers: ["model"],
		description: "Ends this fork with its final answer to the calling program.",
		parameters: Type.Object({ answer: Type.String({ maxLength: 48000 }) }),
		execute: async ({ answer }, api) => {
			const task = forkTasks.get(api.conversationId);

			if (task === undefined) return { output: [{ type: "text", text: "ToolDisabled: this is not a fork" }], isError: true };
			const at = new Date().toISOString();
			await runtime.trace({ execution: null, span: spanId(), parent: forkTurns.get(api.conversationId) ?? task.parent, kind: "tool-call", name: "fork_answer", start: at, end: at, status: "ok", attrs: { fork: task.fork } });
			await runtime.forkAnswer(task.fork, { ok: true, value: answer });

			return { output: [{ type: "text", text: "answered" }], control: { terminate: true } };
		},
	});

	const registry = createRegistry();

	registry.install(
		defineExtension({
			name: "programming-agent",
			tools: [...tools, answerTool],
			hooks: [
				hook(ToolTask, {
					beforeTool: async (call, api) => {
						const policy = await api.snapshot(ToolPolicy, api.conversationId, context);

						const fork = forkTasks.get(api.conversationId);
						const noControl = fork !== undefined && ["program_run", "program_cancel", "say", "bash"].includes(call.name);
						const notSelected = fork !== undefined && ["repl_eval", "program_status"].includes(call.name) && !(fork.tools ?? []).some((name) => name === call.name);
						const takeControl = fork !== undefined && call.name === "repl_eval" && Value.Check(Type.Object({ takeControl: Type.Literal(true) }), call.arguments);

						if (!noControl && !notSelected && !takeControl && !(policy?.disabled ?? []).some((name) => name === call.name)) return undefined;
						const at = new Date().toISOString();

						await runtime.trace({ execution: null, span: spanId(), parent: forkTurns.get(api.conversationId) ?? turn, kind: "tool-call", name: call.name, start: at, end: at, status: "refused", attrs: { error: "ToolDisabled" } });

						return { block: `ToolDisabled: ${call.name} is disabled in this conversation` };
					},
				}),
				hook(GenerationTask, {
					afterResponse: async (message: AssistantMessage, api) => {
						const end = new Date();

						const span = spanId();
						const fork = forkTasks.get(api.conversationId);

						if (fork === undefined) turn = span;
						else forkTurns.set(api.conversationId, span);
						await runtime.trace({
							execution: null,
							span,
							parent: fork?.parent ?? null,
							kind: "turn",
							name: fork === undefined ? "main" : "fork",
							start: new Date(end.getTime() - (message.durationMs ?? 0)).toISOString(),
							end: end.toISOString(),
							status: message.stopReason === "error" || message.stopReason === "aborted" ? "error" : "ok",
							attrs: { alias: options.alias, model: message.model, stopReason: message.stopReason, latencyMs: message.durationMs ?? null, tokens: { input: message.usage.input, output: message.usage.output, cacheRead: message.usage.cacheRead, cacheWrite: message.usage.cacheWrite }, cost: message.usage.cost.total, error: message.errorMessage ?? null, toolCalls: message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : [])) },
						});
					},
				}),
			],
		}),
	);

	const harness = await Harness.open(options.storage, { models: options.models, registry, settings: { compaction: COMPACTION, toolExecution: "sequential" }, env: ({ conversationId }): SandboxEnv | Promise<SandboxEnv> | undefined => (conversationId === root.id ? currentEnv() : undefined) }, context);
	const root = await harness.root(context, { agent: { model: options.model, thinkingLevel: "medium", instructions: options.instructions, tools } });

	await root.commit(async (tx) => {
		(await tx.doc(ToolPolicy, root.id)).disabled = [...options.disabled];
	}, context);

	const runFork = async (task: ForkTask): Promise<void> => {
		const snapshot = await root.context(context);
		const at = snapshot.entries.at(-1)?.id;

		if (at === undefined) {
			await runtime.forkAnswer(task.fork, { ok: false, error: "the main conversation has no committed snapshot" });

			return;
		}

		const fork = await root.fork(at, { ownership: { kind: "ownerless" }, agent: { tools: [...tools, answerTool] } }, context);
		forkTasks.set(fork.id, task);
		const repl = runtime.createForkRepl();
		forkRepls.set(fork.id, repl);
		forkConversations.add(fork);
		const cancel = () => void fork.abort(context);
		task.signal.addEventListener("abort", cancel, { once: true });

		try {
			if (task.signal.aborted) return;
			await fork.submit({ type: "input", content: `${task.task}\nReturn your final answer with fork_answer.`, requestId: task.fork }, context);
			await fork.waitForIdle(context);
			await runtime.forkAnswer(task.fork, { ok: false, error: "the fork ended without fork_answer" });
		} finally {
			await repl.stop();
			forkRepls.delete(fork.id);
			task.signal.removeEventListener("abort", cancel);
			forkTasks.delete(fork.id);
			forkTurns.delete(fork.id);
			forkConversations.delete(fork);
		}
	};

	runtime.forks.listen((task) => {
		const work = runFork(task).catch(async () => runtime.forkAnswer(task.fork, { ok: false, error: "the fork failed" })).finally(() => activeForks.delete(work));
		activeForks.add(work);
	});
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

	runtime.deaths.listen((death) => void deliver({ kind: "death", death }));

	return {
		deliver,
		stop: async () => {
			open = false;
			reading = false;
			runtime.forks.listen(null);
			runtime.deaths.listen(null);
			await intake;
			await root.abort(context);
			await bash.stop();
			await env.cleanup(context);
			await Promise.all([...forkConversations].map((fork) => fork.abort(context)));
			await Promise.all(activeForks);
			const view = await root.context(context);

			writeFileSync(runtime.layout.conversation, `${view.entries.flatMap((entry) => (entry.model ?? []).flatMap(exportLines)).join("\n")}\n`, { mode: 0o600 });
			await harness.close(context);
		},
	};
};
