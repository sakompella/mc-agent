import type { InfrastructureResult } from "./resource-limits.ts";
import { writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { Result, TaggedError } from "better-result";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Json } from "../../mcsdk/src/execution.ts";
import { type Container, SDK_MOUNT, WORKSPACE_MOUNT } from "./launcher.ts";
import type { Host } from "./runtime.ts";
import { spanId, type TraceLine } from "./trace.ts";

/** A job is `starting` until its container runs, then `running`, then in one end state, which it never leaves. */
export type JobState = "starting" | "running" | "finished" | "failed" | "cancelled" | "preempted" | "crashed" | "timed-out";

/** The end states the runtime asks for. The others come from how the process exited. */
type Ending = { state: Extract<JobState, "cancelled" | "preempted" | "timed-out">; reason: string };

/** A body stored once in the run's records, at `records/blobs/<sha256>`. */
export type BlobRef = { sha256: string; bytes: number };

/**
 * What a job keeps (#75). `program` is its path in the workspace and `sourceHash` names the exact source that ran, kept as a blob; it is null until the job's process read it.
 * `executions` are the broker connections its process opened, each an execution of its own.
 * `stdout`, `stderr` and `log` (its log lines from the trace, as JSON lines) are blobs once the job has ended. `controlHeld` holds each span of time it held control, in UTC.
 * `spendUsd` is what its paid model calls cost, in US dollars, from the broker's accounting once they settled; it is 0 until the job has ended.
 */
export type JobRecord = {
	job: string;
	run: string;
	startedBy: string | null;
	program: string;
	sourceHash: string | null;
	args: Json;
	executions: string[];
	state: JobState;
	startedAt: string;
	endedAt: string | null;
	infrastructure?: InfrastructureResult;
	exit: { code: number } | { error: string } | null;
	endReason: string | null;
	controlHeld: { from: string; to: string | null }[];
	stdout: BlobRef | null;
	stderr: BlobRef | null;
	log: BlobRef | null;
	spendUsd: number;
};

/** A job's record with its output and log lines so far. */
export type JobStatus = { record: JobRecord; stdout: string; stderr: string; log: TraceLine[] };

/**
 * A program to run as a job: a `.ts` file by its path in the workspace, the arguments it gets as JSON in `process.argv[2]`, whether it takes control (preempting the holder), the time it may run, if limited, and the span of the tool call that started it.
 * A job that takes control does so through the SDK before its program runs. A job that holds control and loses it to another execution is preempted.
 */
export type RunRequest = { program: string; args: Json; takeControl: boolean; timeLimitMs: number | null; startedBy: string | null };

export class ProgramNotRun extends TaggedError("ProgramNotRun")<{ message: string }> {}

export type Programs = {
	/** Starts a job and resolves with its id as soon as the broker knows it, before its container runs. */
	run(request: RunRequest): Promise<Result<{ job: string }, ProgramNotRun>>;
	status(job: string): JobStatus | null;
	/** Ends the job's process, which frees its control, and resolves with its final record. `preempt` ends it as preempted, `cancel` as cancelled. */
	cancel(job: string, reason: "cancel" | "preempt"): Promise<JobRecord | null>;
	/** The job's final record, once it has ended. */
	ended(job: string): Promise<JobRecord> | null;
	/** An execution started under the span `parent`: a job's, when that is the job's id. */
	executionStarted(execution: string, parent: string | null): void;
	/** Who may send input moved from one execution to another (either may be none) at `at`, the UTC time the broker told of it. */
	controlMoved(from: string | null, to: string | null, at: string): void;
	/** An execution took control from another; the job of the one it was taken from is preempted, unless both are the same job's. */
	controlTaken(from: string, by: string): void;
	/** Cancels every job still running and resolves when all have ended. */
	stop(): Promise<void>;
};

/** The runner's `SourceReport`. */
const SourceReportLine = Type.Object({ source: Type.String() }, { additionalProperties: false });

/** How long a job asked to end may take before its container is killed. */
const GRACE_MS = 1000;

/** The most of a job's stdout or stderr kept, in characters. */
const MAX_OUTPUT_CHARS = 1_000_000;

/** Text kept up to `MAX_OUTPUT_CHARS`; what comes later is counted and noted at the end. */
class Output {
	private kept = "";
	private dropped = 0;

	push(text: string): void {
		const room = MAX_OUTPUT_CHARS - this.kept.length;

		this.kept += text.slice(0, Math.max(room, 0));
		this.dropped += Math.max(text.length - room, 0);
	}

	text(): string {
		return this.dropped === 0 ? this.kept : `${this.kept}\n[${this.dropped} more characters dropped]\n`;
	}
}

type Job = {
	record: JobRecord;
	ending: Ending | null;
	container: Container<"pipe"> | null;
	stdout: Output;
	stderr: Output;
	ended: Promise<JobRecord>;
	settle: (record: JobRecord) => void;
};

const programPath = (raw: string): Result<string, ProgramNotRun> => {
	const path = posix.normalize(raw);

	return path === raw && path.endsWith(".ts") && !path.startsWith("/") && !path.startsWith("../") && !/[\0\n]/.test(path) ? Result.ok(path) : Result.err(new ProgramNotRun({ message: `${JSON.stringify(raw)} is not the normalized path of a .ts file in the workspace` }));
};

/** The span a job's executions hang under: the tool call that started it, or the job itself. */
const spanOf = (job: Job): string => job.record.startedBy ?? job.record.job;

const exitState = (exit: NonNullable<JobRecord["exit"]>): Extract<JobState, "finished" | "failed" | "crashed"> => ("error" in exit ? "failed" : exit.code === 0 ? "finished" : exit.code > 128 ? "crashed" : "failed");

const exitReason = (exit: NonNullable<JobRecord["exit"]>): string => ("error" in exit ? exit.error : exit.code > 128 ? `the process died of signal ${exit.code - 128}` : `the process exited with code ${exit.code}`);

/** Reads `stream` as text until it closes, handing each piece to `onText`. */
const drain = async (stream: ReadableStream<Uint8Array>, onText: (text: string) => void): Promise<void> => {
	const decoder = new TextDecoder();

	for await (const chunk of stream) onText(decoder.decode(chunk, { stream: true }));
	onText(decoder.decode());
};

/** The jobs of one run. Each runs `job-runner.ts` in a container of its own with its own execution, beside the REPL and the other jobs. */
export const startPrograms = (host: Host): Programs => {
	const jobs = new Map<string, Job>();
	const jobOf = (execution: string | null): Job | undefined => (execution === null ? undefined : [...jobs.values()].find((job) => job.record.executions.includes(execution)));
	const now = (): string => new Date().toISOString();
	const save = (job: Job): void => writeFileSync(join(host.layout.jobs, `${job.record.job}.json`), `${JSON.stringify(job.record, null, 2)}\n`, { mode: 0o600 });

	const closeControl = (job: Job, at: string): void => {
		const open = job.record.controlHeld.at(-1);

		if (open !== undefined && open.to === null) open.to = at;
	};

	/** Asks a job to end: its process gets SIGTERM and, after the grace, is killed. Its connections close with it, which frees its control and releases its keys. */
	const end = async (job: Job, ending: Ending): Promise<void> => {
		if (job.ending !== null || job.record.endedAt !== null) return;
		job.ending = ending;

		if (job.container !== null) await terminate(job.container);
	};

	const terminate = async (container: Container<"pipe">): Promise<void> => {
		container.proc.kill("SIGTERM");
		const exited = await Promise.race([container.proc.exited.then(() => true), Bun.sleep(GRACE_MS).then(() => false)]);

		if (!exited) await container.kill();
	};

	const finish = async (job: Job, exit: NonNullable<JobRecord["exit"]>): Promise<void> => {
		closeControl(job, now());
		const spendUsd = job.record.executions.reduce((sum, execution) => sum + host.spentOn(execution), 0);
		const log = job.record.executions.flatMap((execution) => host.logOf(execution));
		const infrastructure = await job.container?.infrastructure;

		job.record = {
			...job.record,
			state: job.ending?.state ?? exitState(exit),
			endedAt: now(),
			exit,
			endReason: job.ending?.reason ?? exitReason(exit),
			stdout: host.blob(job.stdout.text()),
			stderr: host.blob(job.stderr.text()),
			log: host.blob(log.map((line) => `${JSON.stringify(line)}\n`).join("")),
			spendUsd,
		};

		if (infrastructure) job.record.infrastructure = infrastructure;

		save(job);
		job.settle(job.record);
	};

	/** Reads the job's stdout: the first line is the source the runner read, the rest is the program's. */
	const readStdout = (job: Job, stream: ReadableStream<Uint8Array>): Promise<void> => {
		let head: string | null = "";

		return drain(stream, (text) => {
			if (head === null) return job.stdout.push(text);
			head += text;
			const newline = head.indexOf("\n");

			if (newline === -1) return;
			const line = head.slice(0, newline);

			job.stdout.push(head.slice(newline + 1));
			head = null;
			const report = Result.try(() => JSON.parse(line)).unwrapOr(null);

			if (Value.Check(SourceReportLine, report)) job.record.sourceHash = host.blob(report.source).sha256;
			else job.stdout.push(`${line}\n`);
			save(job);
		});
	};

	const start = async (job: Job, takeControl: boolean, timeLimitMs: number | null): Promise<void> => {
		const command = ["bun", "run", `${SDK_MOUNT}/src/job-runner.ts`, `${WORKSPACE_MOUNT}/${job.record.program}`, JSON.stringify(job.record.args), takeControl ? "take" : "leave"];
		const container = await host.start(spanOf(job), command, false);

		if (container.isErr()) return finish(job, { error: container.error.message });
		job.container = container.value;
		const { proc } = container.value;

		if (job.ending !== null) void terminate(container.value);
		else {
			job.record.state = "running";
			save(job);
		}

		const timer = timeLimitMs === null ? null : setTimeout(() => void end(job, { state: "timed-out", reason: `its time limit of ${timeLimitMs} ms passed` }), timeLimitMs);
		const [code] = await Promise.all([proc.exited, readStdout(job, proc.stdout), drain(proc.stderr, (text) => job.stderr.push(text))]);

		if (timer !== null) clearTimeout(timer);
		await finish(job, { code });
	};

	return {
		run: async (request) => {
			const program = programPath(request.program);

			if (program.isErr()) return Result.err(program.error);
			const id = `j-${spanId().slice(0, 8)}`;
			const { promise, resolve } = Promise.withResolvers<JobRecord>();

			const job: Job = {
				record: { job: id, run: host.run, startedBy: request.startedBy, program: program.value, sourceHash: null, args: request.args, executions: [], state: "starting", startedAt: now(), endedAt: null, exit: null, endReason: null, controlHeld: [], stdout: null, stderr: null, log: null, spendUsd: 0 },
				ending: null,
				container: null,
				stdout: new Output(),
				stderr: new Output(),
				ended: promise,
				settle: resolve,
			};

			jobs.set(id, job);
			save(job);
			void start(job, request.takeControl, request.timeLimitMs);

			return Result.ok({ job: id });
		},
		status: (id) => {
			const job = jobs.get(id);

			return job === undefined ? null : { record: structuredClone(job.record), stdout: job.stdout.text(), stderr: job.stderr.text(), log: host.logOf(id) };
		},
		cancel: async (id, reason) => {
			const job = jobs.get(id);

			if (job === undefined) return null;
			await end(job, reason === "preempt" ? { state: "preempted", reason: "preempted by program.cancel" } : { state: "cancelled", reason: "cancelled by program.cancel" });

			return job.ended;
		},
		ended: (id) => jobs.get(id)?.ended ?? null,
		executionStarted: (execution, parent) => {
			const job = [...jobs.values()].find((candidate) => spanOf(candidate) === parent);

			if (job === undefined) return;
			job.record.executions.push(execution);
			save(job);
		},
		controlMoved: (from, to, at) => {
			const lost = jobOf(from);
			const gained = jobOf(to);

			if (lost === gained) return;

			if (lost !== undefined) closeControl(lost, at);

			gained?.record.controlHeld.push({ from: at, to: null });
		},
		controlTaken: (from, by) => {
			const lost = jobOf(from);
			const taker = jobOf(by);

			if (lost !== undefined && lost !== taker) void end(lost, { state: "preempted", reason: `preempted by ${taker?.record.job ?? by}` });
		},
		stop: async () => {
			const running = [...jobs.values()].filter((job) => job.record.endedAt === null);

			await Promise.all(running.map((job) => end(job, { state: "cancelled", reason: "the runtime stopped" })));
			await Promise.all(running.map((job) => job.ended));
		},
	};
};
