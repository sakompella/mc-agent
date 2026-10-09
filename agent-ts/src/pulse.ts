import { defineTask, type TaskOutcome } from "@earendil-works/pi-durable";
import { frameMeta, nextFrame } from "./bridge.ts";
import type { Deps } from "./config.ts";
import type { InputBody } from "./controls.ts";
import { EpisodeDoc } from "./episode.ts";
import { doneEvent, failedEvent } from "./events.ts";

export const PULSE_TASK = "clef.pulse";

/** One accepted act. The request was built from the validated action when the model asked for it. */
export type PulseInput = {
	id: number;
	control: string;
	amount: number | null;
	request: InputBody;
	/** How long the player keeps moving after the request. */
	moveMs: number;
	/** The frame the decision was made on, so the done event can wait for a different one. */
	afterFrameId: number | null;
};

/**
 * `sending` is the intent, committed before the request goes out. A crash while a task is in `sending` leaves it unknown
 * whether the pulse was sent, so recovery assumes it was: at most once, never twice. A held key expires on its own.
 */
export type PulseState =
	| { phase: "send" }
	| { phase: "sending" }
	| { phase: "wait"; sentAtMs: number; error: string | null }
	| { phase: "report"; error: string | null };

export type PulseResult = "reported" | "replaced" | "ended";

const completed = (result: PulseResult): TaskOutcome<PulseResult> => ({ status: "completed", result });

/** Settles when the signal fires, so a sleep on an injected clock does not hold up an abort. */
const aborted = (signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));

/** Runs `job` after every earlier job, so two pulses reach the bridge in the order they were committed. */
export function serial(): <T>(job: () => Promise<T>) => Promise<T> {
	let tail: Promise<unknown> = Promise.resolve();
	return (job) => {
		const run = tail.then(job, job);
		tail = run.catch(() => undefined);
		return run;
	};
}

/**
 * The background half of `act`: sends the pulse, lets it run, then appends the done event and wakes the model.
 * A pulse is current while the episode document names its id. A newer act, `done` or the end of the episode clears or
 * replaces that, and a pulse that finds itself no longer current ends without a word.
 */
export function createPulseTask({ game, clock, config }: Deps) {
	const sendInOrder = serial();
	return defineTask<PulseInput, PulseState, PulseResult, object>({
		name: PULSE_TASK,
		version: 1,
		initial: () => ({ phase: "send" }),
		phases: {
			send: async (task, runtime, context) => {
				let current = true;
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(EpisodeDoc, runtime.conversationId);
					current = doc.action?.id === task.input.id && doc.outcome === null;
					return current ? { status: "running", checkpoint: { phase: "sending" } } : { status: "terminal", outcome: completed("replaced") };
				}, context);
				if (!current) return;
				let error: string | null = null;
				await sendInOrder(() => game.sendInput(task.input.request)).catch((e: Error) => {
					error = `send ${e.name}: ${e.message}`.slice(0, 300);
				});
				const sentAtMs = clock.now();
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait", sentAtMs, error } }), context);
			},
			sending: async (_task, runtime, context) => {
				const sentAtMs = clock.now();
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait", sentAtMs, error: null } }), context);
			},
			wait: async (task, runtime, context) => {
				const { sentAtMs, error } = task.state.checkpoint;
				const until = sentAtMs + (error === null ? task.input.moveMs + config.settleMs : 0);
				await Promise.race([clock.sleep(Math.max(0, until - clock.now())), aborted(runtime.signal)]);
				runtime.signal.throwIfAborted();
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "report", error } }), context);
			},
			report: async (task, runtime, context) => {
				const { id, control, amount, afterFrameId } = task.input;
				const { error } = task.state.checkpoint;
				const before = await runtime.snapshot(EpisodeDoc, runtime.conversationId, context);
				if (before?.action?.id !== id || before.outcome !== null) {
					await runtime.commit(() => ({ status: "terminal", outcome: completed("replaced") }), context);
					return;
				}
				const frame =
					(await nextFrame(game, afterFrameId, clock, config.frameWaitMs).catch(() => null)) ?? (await game.newestFrame().catch(() => null));
				const content = error === null ? doneEvent({ id, control, amount }, frame) : failedEvent({ id, control, amount }, error, frame);
				const conversation = await runtime.conversation(runtime.conversationId, context);
				await conversation?.submit({ type: "input", content, whenBusy: "steer", requestId: `pulse-${id}` }, context);
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(EpisodeDoc, runtime.conversationId);
					if (doc.action?.id !== id) return { status: "terminal", outcome: completed("replaced") };
					doc.action = null;
					if (frame !== null) doc.frame = frameMeta(frame);
					return { status: "terminal", outcome: completed("reported") };
				}, context);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
}
