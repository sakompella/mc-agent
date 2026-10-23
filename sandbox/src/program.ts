import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { Result } from "better-result";
import type { JobRecord } from "./jobs.ts";
import { type RunLayout, RuntimeFailed, type RuntimeOptions, startRuntime } from "./runtime.ts";

export type ProgramRun = RuntimeOptions & { program: string };

/**
 * `program run`: starts a runtime, copies the program into its workspace as `program.ts`, runs it as one job that takes control, and stops the runtime when the job ends.
 * `onStarted` gets a function that cancels the job. Resolves with the job's final record.
 */
export const runProgram = async (options: ProgramRun, onStarted: (cancel: () => void) => void = () => undefined): Promise<Result<{ layout: RunLayout; record: JobRecord }, RuntimeFailed>> => {
	const runtime = await startRuntime(options);

	if (runtime.isErr()) return Result.err(runtime.error);
	const { layout, program, stop } = runtime.value;
	const copied = Result.try(() => copyFileSync(options.program, join(layout.workspace, "program.ts")));
	const job = copied.isErr() ? null : await program.run({ program: "program.ts", args: null, takeControl: true, timeLimitMs: null, startedBy: null });

	if (job === null || job.isErr()) {
		await stop();

		return Result.err(new RuntimeFailed({ message: job === null ? `cannot copy ${options.program} into the workspace` : job.error.message }));
	}

	onStarted(() => void program.cancel(job.value.job, "cancel"));
	const record = await program.ended(job.value.job);

	await stop();

	return record === null ? Result.err(new RuntimeFailed({ message: "the job is gone" })) : Result.ok({ layout, record });
};
