import { Result } from "better-result";
import { type ControlLost, controlLostMessage } from "./runtime-pause.ts";
import { COPY_TREE } from "./run-start.ts";
import type { RunLayout, Runtime, Unshare } from "./runtime.ts";
import { runSteps, type Step, type StepFailure } from "./steps.ts";
import { type Json, spanId } from "./trace.ts";

/** Copies the workspace into the records once nothing runs in it, as the runtime's user, through the containers' user namespace, and traces what it skipped. */
export const saveWorkspace = async (layout: RunLayout, unshare: Unshare, writeTrace: Runtime["trace"]): Promise<void> => {
	const at = new Date().toISOString();
	const copied = await unshare([process.execPath, COPY_TREE, layout.workspace, layout.savedWorkspace]);
	const skipped = copied.andThen((text) => Result.try(() => JSON.parse(text)));

	await writeTrace({
		execution: null,
		span: spanId(),
		parent: null,
		kind: "event",
		name: "workspace.saved",
		start: at,
		end: new Date().toISOString(),
		status: skipped.isOk() ? "ok" : "error",
		attrs: skipped.isOk() ? { skipped: skipped.value } : { error: skipped.error.message },
	});
};

/** How a run stops: the steps that close what it opened, in order, and how its manifest is finished. */
export type Stopping = {
	closing: Step[];
	/** Marks the run stopped, once its steps ran. */
	stopped: () => void;
	/** The control outage the run gave up on, which is its outcome in place of the caller's. */
	controlLoss: () => ControlLost | null;
	finish: (outcome: Json, failures: readonly StepFailure[]) => void;
};

/** Runs the closing steps, then finishes the manifest with the outcome and every failed step: `failures`, the caller's, then the run's own. */
export const stopRun = async (stopping: Stopping, outcome: Json, failures: readonly StepFailure[]): Promise<StepFailure[]> => {
	const own = await runSteps(stopping.closing);
	const all = [...failures, ...own];

	stopping.stopped();
	const loss = stopping.controlLoss();
	const finalOutcome = loss === null ? outcome : { failed: controlLostMessage(loss), infrastructure: { kind: "control-lost", ...loss } };
	const written = await runSteps([{ name: "manifest", run: () => stopping.finish(finalOutcome, all) }]);

	return [...all, ...written];
};
