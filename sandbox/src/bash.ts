import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ExecutionEnv, ExecutionError, Result, ShellExecResult } from "@earendil-works/pi-durable/env";
import { TaggedError } from "better-result";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { InFlightCall } from "./broker-executions.ts";
import type { Activity } from "./idle.ts";
import { recordParser, versionedRecordParser } from "./record-parser.ts";
import type { RunPause } from "./run-pause.ts";
import type { Runtime } from "./runtime.ts";
import { spanId } from "./trace.ts";

/** How long `bash` waits for a command before it answers `running, id N`. */
export const BASH_WAIT_MS = 15_000;

/** The most of a log's start and of its end that an answer or an end event shows, so both fit the main loop's result cap: the start holds a command's first error, the end its last word. */
const HEAD_BYTES = 4 * 1024;

const TAIL_BYTES = 12 * 1024;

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

/** What a call answers: the ended command and the processes it left running (`left`, their PIDs in the environment), or the running one. */
export type BashAnswer = { kind: "ended"; record: EndedBash; left: readonly number[] } | { kind: "running"; record: BashRecord };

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

/** What a command left running when it ended, as its answer says it. */
const leftText = (left: readonly number[]): string =>
	left.length === 0
		? ""
		: ` ${left.length === 1 ? "1 process it started is" : `${left.length} processes it started are`} still running (PID ${left.join(", ")}): ${left.length === 1 ? "it goes" : "they go"} on until killed with \`kill PID\` or until the run ends.`;

/** Whether a command ended with exit code 1 and wrote nothing: a `grep` or `pgrep` that found nothing, or a `test` that was false. That is an answer, not an error. */
export const endedQuietlyWithOne = ({ end }: EndedBash): boolean => end.status.kind === "exited" && end.status.code === 1 && end.tail.trim() === "";

const inFlightText = ({ end }: EndedBash): string =>
	end.lastInFlight == null ? "" : ` Last in-flight call: ${end.lastInFlight.kind} (request ${end.lastInFlight.request}, execution ${end.lastInFlight.execution}, started ${end.lastInFlight.start}).`;

export const endedText = (ended: EndedBash, left: readonly number[] = []): string => {
	const { end, log, timeoutS } = ended;

	if (endedQuietlyWithOne(ended)) return `no output (exit 1).${leftText(left)}${inFlightText(ended)}`;

	if (end.status.kind === "timed-out")
		return `timed out after ${timeoutS} s and was killed.${leftText(left)}${inFlightText(ended)} Output (${log} holds everything it wrote before the kill):\n${end.tail}`;

	return `${statusText(end.status, timeoutS)}.${leftText(left)}${inFlightText(ended)} Output (${log}):\n${end.tail}`;
};

/** The line the environment's guardian writes when a command's own process has ended with processes left running: its exit code (a signal as 128 + its number), then their PIDs. */
const LEFT_LINE = /lamo-guardian-left (\d+)((?: \d+)*)\n/;

/**
 * Run in the environment when a command's `timeout` has passed, before the command is killed. A command that pipes a program into `tail`, `head` or `grep` shows nothing when the whole tree is killed at once, as the filter dies before it writes.
 * This stops the command's shell, so no later command starts, and ends the programs at the head of its pipelines, which gives the programs after them the end of their input: they write what they have to the log and exit. It waits for them, a second and a half at most.
 * `$1` is a regular expression for the command line of the shell, `bash /work/.bash/N.sh`.
 */
const DRAIN_PIPES = `
roots=$(pgrep -f -- "$1") || exit 0
alive() { [ -d /proc/$1 ] && ! grep -q '^State:[[:space:]]*Z' /proc/$1/status 2>/dev/null; }
all=""; queue=$roots
while [ -n "$queue" ]; do
  next=""
  for p in $queue; do all="$all $p"; next="$next $(pgrep -P "$p")"; done
  queue=$(echo $next)
done
for r in $roots; do kill -STOP "$r" 2>/dev/null; done
declare -A fdout fdin
for p in $all; do fdout[$p]=$(readlink /proc/$p/fd/1 2>/dev/null); fdin[$p]=$(readlink /proc/$p/fd/0 2>/dev/null); done
heads=""
for p in $all; do
  case \${fdout[$p]} in pipe:*) ;; *) continue;; esac
  fed=0
  for q in $all; do [ "$q" != "$p" ] && [ "\${fdout[$q]}" = "\${fdin[$p]}" ] && fed=1; done
  [ $fed = 0 ] && heads="$heads $p"
done
[ -n "$heads" ] || exit 0
for p in $heads; do kill -TERM "$p" 2>/dev/null; done
readers=""; fed=" $heads "
changed=1
while [ $changed = 1 ]; do
  changed=0
  for p in $all; do
    case "$readers $heads" in *" $p "*|*" $p") continue;; esac
    for q in $fed; do
      if [ "\${fdin[$p]}" = "\${fdout[$q]}" ] && [ -n "\${fdin[$p]}" ]; then readers="$readers $p"; fed="$fed $p"; changed=1; break; fi
    done
  done
done
for i in $(seq 30); do
  waiting=0
  for p in $readers; do alive $p && waiting=1; done
  [ $waiting = 0 ] && break
  sleep 0.05
done
`;

/** The longest the draining of a timed-out command's pipes may take, the environment's own start of it included, before the command is killed anyway. */
const DRAIN_MS = 3_000;

const regexEscaped = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

const RUN_END = "run-end";

const TIMED_OUT = "timed-out";

const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * Put on the script's first line, after its `exec`, so the command starts on line 2: when the command's shell exits 0 with the status of its last pipeline, and a stage
 * before the last in it exited non-zero other than by SIGPIPE (141, a stage whose reader closed early, as in `cmd | head`), it writes a line naming those stages to the
 * log, as the command's exit code hides them. The trap's own trace, under `set -x`, goes nowhere.
 */
const PIPE_FAILURES = `lamo_pipe_failures() { local code=$1 failed="" i; shift; [ "$code" = 0 ] || return 0; for ((i = 1; i < $#; i++)); do case \${!i} in 0 | 141) ;; *) failed+="\${failed:+, }stage $i of $# exited \${!i}" ;; esac; done; [ -z "$failed" ] || echo "[pipeline: $failed; the exit code is the last stage's]"; }; trap '{ lamo_pipe_failures "$?" "\${PIPESTATUS[@]}"; } 2>/dev/null' EXIT`;

const statusOf = (result: Result<ShellExecResult, ExecutionError>, signal: AbortSignal): BashStatus => {
	if (result.ok) return { kind: "exited", code: result.value.exitCode };

	if (result.error.code === "aborted") return signal.reason === RUN_END ? { kind: "run-ended" } : signal.reason === TIMED_OUT ? { kind: "timed-out" } : { kind: "aborted" };

	return { kind: "failed", message: result.error.message };
};

/**
 * A log as an answer shows it: whole when it fits in `HEAD_BYTES + TAIL_BYTES`, else its start up to its last whole line within `HEAD_BYTES` and its end from its
 * first whole line within `TAIL_BYTES`, with a line between them saying how many bytes were cut and that `path` holds them; empty if it cannot be read.
 */
const logShown = async (env: ExecutionEnv, path: string): Promise<string> => {
	const context = BACKGROUND_CONTEXT;
	const opened = await env.openBinaryReader(path, undefined, context);

	if (!opened.ok) return "";
	const reader = opened.value;
	const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

	try {
		const info = await reader.info(context);

		if (!info.ok) return "";
		const { size } = info.value;

		if (size <= HEAD_BYTES + TAIL_BYTES) {
			const whole = await reader.read(0, size, context);

			return whole.ok ? decode(whole.value) : "";
		}

		const head = await reader.read(0, HEAD_BYTES, context);
		const tail = await reader.read(size - TAIL_BYTES, TAIL_BYTES, context);

		if (!head.ok || !tail.ok) return "";
		const headEnd = head.value.lastIndexOf(10) + 1 || head.value.length;
		const tailStart = tail.value.indexOf(10) + 1;
		const cut = size - headEnd - (TAIL_BYTES - tailStart);
		const headText = decode(head.value.subarray(0, headEnd));

		return `${headText}${headText.endsWith("\n") ? "" : "\n"}[... ${cut} bytes cut here; ${path} holds the whole output ...]\n${decode(tail.value.subarray(tailStart))}`;
	} finally {
		await reader.close(context);
	}
};

/**
 * The run's bash commands. Each runs as `bash <cwd>/.bash/<id>.sh` in the environment, the command text in that file and not in any process's argv, so a `pkill -f` of
 * the agent's cannot match the shell running it, with its output in `<cwd>/.bash/<id>.log`, under the environment's guardian. A command ends when its own process does,
 * and its answer and record say how. What it left running (started with `&` or `nohup`, or detached) stays, listed as `left` in the answer and the end event: it is part
 * of the command until the last of those processes ends, a `kill` ends them, and so does `stop`. A command that answers `running` is no longer the call's: it ends by
 * itself, by `kill`, by its timeout or at `stop`, and then `ended` hears it, once, and answers whether it put the end into the conversation. A call waits at most `waitMs`
 * for its answer, log and record included. A command's `timeout` counts only time outside the run's `pause`, and stops counting when its own process ends.
 * Each command is marked running in `activity` from its start until its last process ends.
 */
export const openBashCommands = (options: {
	records: string;
	waitMs: number;
	trace: Runtime["trace"];
	pause: RunPause;
	activity?: Activity;
	lastInFlight?: (span: string) => InFlightCall | null;
	started?: (record: BashRecord) => void;
	ended: (record: EndedBash, left: readonly number[]) => Promise<boolean>;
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
		const inline = Promise.withResolvers<{ record: EndedBash; left: readonly number[] }>();
		let timedOut: (() => void) | undefined;
		let finishing: Promise<void> | null = null;

		options.started?.(record);
		write(record);
		const release = options.activity?.begin();
		let exec: ReturnType<typeof env.exec>;

		/** The command's own process has ended, with its `status` and the processes it `left` running: record, answer, tell and trace it, once. */
		const finish = (status: BashStatus, left: readonly number[]): Promise<void> =>
			(finishing ??= (async () => {
				timedOut?.();
				const at = new Date().toISOString();
				const lastInFlight = options.lastInFlight?.(record.span) ?? null;
				const tail = await logShown(env, record.log);
				const ended: EndedBash = { ...record, end: { at, status, tail, event: false, lastInFlight } };

				write(ended);

				if (answered === "not yet") {
					answered = "ended";
					inline.resolve({ record: ended, left });
				}

				const event = answered === "running" && (await options.ended(ended, left));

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
					attrs: { id, mode: record.mode, log: record.log, status: status.kind, exitCode: status.kind === "exited" ? status.code : null, left: left.length, event },
				});
			})());

		let heard = "";

		const onOutput = (text: string): void => {
			heard += text;
			const found = LEFT_LINE.exec(heard);

			if (found === null) return;
			heard = "";
			void finish({ kind: "exited", code: Number(found[1]) }, (found[2] ?? "").split(" ").filter(Boolean).map(Number));
		};

		try {
			const written = await env.writeFile(script, `exec >${quoted(record.log)} 2>&1; ${PIPE_FAILURES}\n${args.command}`, BACKGROUND_CONTEXT);

			if (!written.ok) throw new Error(`cannot write ${script}: ${written.error.message}`);
			exec = env.exec(["bash", script], { env: { MCSDK_PARENT: record.span }, inheritEnv: true, onOutput }, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
		} catch (error) {
			release?.();
			throw error;
		}

		const drain = async (): Promise<void> => {
			const drained = env.exec(["bash", "-c", DRAIN_PIPES, "drain", `^bash ${regexEscaped(script)}$`], { inheritEnv: true }, BACKGROUND_CONTEXT);

			await Promise.race([drained, Bun.sleep(DRAIN_MS)]).catch(() => undefined);
		};

		timedOut = args.timeout === undefined ? undefined : options.pause.deadline(args.timeout * 1000, () => void drain().then(() => controller.abort(TIMED_OUT)));

		const done = exec
			.then(async (result): Promise<void> => {
				await finish(statusOf(result, controller.signal), []);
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

		return ended === null ? { kind: "running", record } : { kind: "ended", record: ended.record, left: ended.left };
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
