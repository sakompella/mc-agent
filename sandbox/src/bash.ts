import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ExecutionEnv, ExecutionError, Result, ShellExecResult } from "@earendil-works/pi-durable/env";
import { TaggedError } from "better-result";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { InFlightCall } from "./broker.ts";
import type { Activity } from "./idle.ts";
import { recordParser, versionedRecordParser } from "./record-parser.ts";
import type { RunPause } from "./run-pause.ts";
import type { Runtime } from "./runtime.ts";
import { spanId } from "./trace.ts";

/** How long `bash` waits for a command before it answers `running, id N`. */
export const BASH_WAIT_MS = 15_000;

/** The most of a log's end that an answer or an end event shows, so it fits the main loop's result cap. */
const TAIL_BYTES = 16 * 1024;

/** How a command ended: it exited (a signal shows as 128 + its number), its `timeout` passed outside the run's pauses, the tool call waiting on it was aborted, the run ended, the environment failed, or the runtime died first and `reconcile` ended it. */
export const BashStatus = Type.Union([
	Type.Object({ kind: Type.Literal("exited"), code: Type.Number() }),
	Type.Object({ kind: Type.Literal("timed-out") }),
	Type.Object({ kind: Type.Literal("aborted") }),
	Type.Object({ kind: Type.Literal("run-ended") }),
	Type.Object({ kind: Type.Literal("failed"), message: Type.String() }),
	Type.Object({ kind: Type.Literal("interrupted") }),
]);

export type BashStatus = Static<typeof BashStatus>;

/**
 * One bash command, as `records/bash/<id>.json` holds it. It is written when the command starts, with `end` null, and whole again when it ends.
 * `id` counts from 1 in the run. `span` is the command's trace span, the `MCSDK_PARENT` of its executions; `parent` is the tool call that started it.
 * `log` is its whole output, in the sandbox. `end.event` says whether its end went into the conversation as an event: the record is written with it false when the command ends, and again with it true once the event was submitted.
 * A command whose runtime died before it ended keeps `end` null until `reconcile` writes it `interrupted`.
 */
export const BASH_RECORD_VERSION = 1;

const BashEnd = Type.Object({ at: Type.String(), status: BashStatus, tail: Type.String(), event: Type.Boolean(), lastInFlight: Type.Union([InFlightCall, Type.Null()]) });

const BashFields = {
	id: Type.Integer(),
	command: Type.String(),
	mode: Type.Union([Type.Literal("waited"), Type.Literal("async")]),
	span: Type.String(),
	parent: Type.String(),
	log: Type.String(),
	timeoutS: Type.Union([Type.Number(), Type.Null()]),
	startedAt: Type.String(),
	end: Type.Union([BashEnd, Type.Null()]),
};

export const BashRecord = Type.Object({ schemaVersion: Type.Literal(BASH_RECORD_VERSION), ...BashFields });

export type BashRecord = Static<typeof BashRecord>;

/** A bash record from before records had versions, whose end may lack `lastInFlight`. */
export const HistoricalBashRecord = Type.Object({
	...BashFields,
	end: Type.Union([Type.Object({ ...BashEnd.properties, lastInFlight: Type.Optional(BashEnd.properties.lastInFlight) }), Type.Null()]),
});

export type HistoricalBashRecord = Static<typeof HistoricalBashRecord>;

export type RecordedBashRecord = BashRecord | HistoricalBashRecord;

export class BashRecordInvalid extends TaggedError("BashRecordInvalid")<{ message: string }> {}

export const parseBashRecord = recordParser(BashRecord, BashRecordInvalid);

export const parseRecordedBashRecord = versionedRecordParser({ name: "bash record", version: BASH_RECORD_VERSION, current: BashRecord, historical: HistoricalBashRecord, Invalid: BashRecordInvalid });

export type EndedBash = BashRecord & { end: NonNullable<BashRecord["end"]> };

export type BashArgs = { command: string; timeout?: number; async?: boolean };

/** What a call answers: the ended command, or the running one. */
export type BashAnswer = { kind: "ended"; record: EndedBash } | { kind: "running"; record: BashRecord };

export type BashCommands = {
	/** Starts a command in `env` and waits for it as its mode says; `signal` aborts it while the call still waits. */
	run(args: BashArgs, parent: string, env: ExecutionEnv, signal: AbortSignal | undefined): Promise<BashAnswer>;
	/** Ends every command still running, as ended by the run's end, once each record is written. */
	stop(): Promise<void>;
};

export const statusText = (status: BashStatus, timeoutS: number | null): string => {
	switch (status.kind) {
		case "exited":
			return status.code > 128 && status.code <= 192 ? `exit code ${status.code} (signal ${status.code - 128})` : `exit code ${status.code}`;
		case "timed-out":
			return `timed out after ${timeoutS} s`;
		case "aborted":
			return "aborted";
		case "run-ended":
			return "ended by the run's end";
		case "failed":
			return `failed: ${status.message}`;
		case "interrupted":
			return "interrupted: the runtime died first";
	}
};

export const endedText = ({ end, log, timeoutS }: EndedBash): string =>
	`${statusText(end.status, timeoutS)}.${end.lastInFlight == null ? "" : ` Last in-flight call: ${end.lastInFlight.kind} (request ${end.lastInFlight.request}, execution ${end.lastInFlight.execution}, started ${end.lastInFlight.start}).`} Output (tail of ${log}):\n${end.tail}`;

const RUN_END = "run-end";

const TIMED_OUT = "timed-out";

const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

const statusOf = (result: Result<ShellExecResult, ExecutionError>, signal: AbortSignal): BashStatus => {
	if (result.ok) return { kind: "exited", code: result.value.exitCode };

	if (result.error.code === "aborted") return signal.reason === RUN_END ? { kind: "run-ended" } : signal.reason === TIMED_OUT ? { kind: "timed-out" } : { kind: "aborted" };

	return { kind: "failed", message: result.error.message };
};

/** The end of a log, from its first whole line within `TAIL_BYTES`; empty if it cannot be read. */
const logTail = async (env: ExecutionEnv, path: string): Promise<string> => {
	const context = BACKGROUND_CONTEXT;
	const opened = await env.openBinaryReader(path, undefined, context);

	if (!opened.ok) return "";
	const reader = opened.value;

	try {
		const info = await reader.info(context);

		if (!info.ok) return "";
		const from = Math.max(0, info.value.size - TAIL_BYTES);
		const bytes = await reader.read(from, info.value.size - from, context);

		if (!bytes.ok) return "";
		const text = new TextDecoder().decode(bytes.value);

		return from === 0 ? text : text.slice(text.indexOf("\n") + 1);
	} finally {
		await reader.close(context);
	}
};

/**
 * The run's bash commands. Each runs as `bash <cwd>/.bash/<id>.sh` in the environment, the command text in that file and not in any process's argv, so a `pkill -f` of
 * the agent's cannot match the shell running it, with its output in `<cwd>/.bash/<id>.log`, under the environment's guardian, which kills
 * whatever the command leaves running when it ends. A command that answers `running` is no longer the call's: it ends by itself, by `kill`, by its timeout or at `stop`,
 * and then `ended` hears it, once, and answers whether it put the end into the conversation. A call waits at most `waitMs` for its answer, log and record included.
 * A command's `timeout` counts only time outside the run's `pause`. Each command is marked running in `activity` from its start until its process ends.
 */
export const openBashCommands = (options: {
	records: string;
	waitMs: number;
	trace: Runtime["trace"];
	pause: RunPause;
	activity?: Activity;
	lastInFlight?: (span: string) => InFlightCall | null;
	started?: (record: BashRecord) => void;
	ended: (record: EndedBash) => Promise<boolean>;
}): BashCommands => {
	const running = new Map<number, { controller: AbortController; done: Promise<void> }>();
	let last = 0;

	mkdirSync(options.records, { recursive: true, mode: 0o700 });

	const write = (record: BashRecord): void => {
		const path = join(options.records, `${record.id}.json`);

		writeFileSync(`${path}.tmp`, `${JSON.stringify(record)}\n`, { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
	};

	const run: BashCommands["run"] = async (args, parent, env, signal) => {
		const id = ++last;
		const dir = `${env.cwd}/.bash`;
		const script = `${dir}/${id}.sh`;

		const record: BashRecord = {
			schemaVersion: BASH_RECORD_VERSION,
			id,
			command: args.command,
			mode: args.async === true ? "async" : "waited",
			span: spanId(),
			parent,
			log: `${dir}/${id}.log`,
			timeoutS: args.timeout ?? null,
			startedAt: new Date().toISOString(),
			end: null,
		};

		let answered: "not yet" | "ended" | "running" = record.mode === "async" ? "running" : "not yet";
		const controller = new AbortController();
		const inline = Promise.withResolvers<EndedBash>();

		options.started?.(record);
		write(record);
		const release = options.activity?.begin();
		let exec: ReturnType<typeof env.exec>;

		try {
			const written = await env.writeFile(script, `exec >${quoted(record.log)} 2>&1\n${args.command}`, BACKGROUND_CONTEXT);

			if (!written.ok) throw new Error(`cannot write ${script}: ${written.error.message}`);
			exec = env.exec(["bash", script], { env: { MCSDK_PARENT: record.span }, inheritEnv: true }, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
		} catch (error) {
			release?.();
			throw error;
		}

		const timedOut = args.timeout === undefined ? undefined : options.pause.deadline(args.timeout * 1000, () => controller.abort(TIMED_OUT));

		const done = exec
			.then(async (result): Promise<void> => {
				const at = new Date().toISOString();
				const status = statusOf(result, controller.signal);
				const lastInFlight = options.lastInFlight?.(record.span) ?? null;
				const tail = await logTail(env, record.log);
				const ended: EndedBash = { ...record, end: { at, status, tail, event: false, lastInFlight } };

				write(ended);

				if (answered === "not yet") {
					answered = "ended";
					inline.resolve(ended);
				}

				const event = answered === "running" && (await options.ended(ended));

				if (event) write({ ...ended, end: { ...ended.end, event } });
				await options.trace({
					execution: null,
					span: record.span,
					parent,
					kind: "bash",
					name: "bash",
					start: record.startedAt,
					end: at,
					status: status.kind === "exited" && status.code === 0 ? "ok" : "error",
					attrs: { id, mode: record.mode, log: record.log, status: status.kind, exitCode: status.kind === "exited" ? status.code : null, event },
				});
				running.delete(id);
			})
			.finally(() => {
				timedOut?.();
				release?.();
			});

		running.set(id, { controller, done });

		if (answered === "running") return { kind: "running", record };
		const abort = () => controller.abort();
		const waited = Promise.withResolvers<null>();

		const timer = setTimeout(() => {
			if (answered !== "not yet") return;
			answered = "running";
			waited.resolve(null);
		}, options.waitMs);

		signal?.addEventListener("abort", abort, { once: true });

		if (signal?.aborted === true) abort();

		const ended = await Promise.race([inline.promise, waited.promise]).finally(() => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		});

		return ended === null ? { kind: "running", record } : { kind: "ended", record: ended };
	};

	return {
		run,
		stop: async () => {
			const left = [...running.values()];

			for (const command of left) command.controller.abort(RUN_END);
			await Promise.all(left.map((command) => command.done));
		},
	};
};
