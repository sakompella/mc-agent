import { defineTask, type JsonObject, type NextTaskState, type TaskOutcome, type Tx } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { type FrameMeta, frameMeta, type Frame, nextFrame } from "./bridge.ts";
import type { Deps } from "./config.ts";
import { type Action, type InputBody, inputBody, parseAction, pulseMs, stop } from "./controls.ts";
import { EpisodeDoc, type EpisodeState, type LogLine, type RunningAction } from "./episode.ts";
import { localIso, thinkingTokens } from "./log.ts";
import { buildRequest } from "./model.ts";
import { MEMORY_STEPS } from "./prompt.ts";

export const STEP_TASK = "clef.step";

/** `round` ties the step to the owner messages seen so far. `steer` is what the owner said, to put in this step's request. */
export type StepInput = { round: number; afterFrameId: number | null; steer: string[] };

type Answer = { text: string; usage: JsonObject | null; error: string | null; timedOut: boolean; latencyMs: number };

/** What a sent action has to do, and the frame it was decided on. */
export type PulseJob = { id: number; request: InputBody; moveMs: number; frameId: number };

/**
 * One decision and its pulse. `see` fetches a new frame, `ask` makes the model call, `act` turns the reply into a log line and
 * a pulse, and the rest carries the pulse out. Every phase commits a checkpoint, so a restart repeats at most the model call.
 * `sending` is the intent, committed before the request goes out: a crash in it leaves it unknown whether the pulse was
 * sent, so recovery assumes it was (at most once). A held key expires on its own.
 */
export type StepState =
	| { phase: "see" }
	| { phase: "ask"; frame: FrameMeta; png: string }
	| { phase: "act"; frame: FrameMeta; frameBytes: number; answer: Answer }
	| { phase: "send"; pulse: PulseJob }
	| { phase: "sending"; pulse: PulseJob }
	| { phase: "wait"; pulse: PulseJob; sentAtMs: number; error: string | null }
	| { phase: "report"; pulse: PulseJob };

export type StepResult = "sent" | "dropped" | "failed" | "done" | "replaced" | "ended";

const completed = (result: StepResult): NextTaskState<StepState, StepResult> => ({ status: "terminal", outcome: { status: "completed", result } as TaskOutcome<StepResult> });

/** The step still counts: nobody ended the episode and no owner message replaced it. */
const wanted = (doc: Readonly<EpisodeState>, input: StepInput): boolean => doc.outcome === null && doc.round === input.round;

/** Settles when the signal fires, so a sleep on an injected clock does not hold up an abort. */
const aborted = (signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));

const BRIDGE_RETRY_MS = 100;

export function createStepTask({ game, clock, config, brain, model, prompts }: Deps) {
	/** The next step, or the end of the episode when the step cap is reached. */
	async function continueFrom(tx: Tx, doc: EpisodeState, conversationId: ConversationId, afterFrameId: number | null): Promise<void> {
		if (doc.step >= doc.maxSteps) {
			doc.outcome ??= "steps";
			return;
		}
		await tx.createTask(step, { round: doc.round, afterFrameId, steer: [] }, { ownership: { kind: "conversation" }, conversationId, background: true });
	}

	const step = defineTask<StepInput, StepState, StepResult, object>({
		name: STEP_TASK,
		version: 1,
		initial: () => ({ phase: "see" }),
		phases: {
			see: async (task, runtime, context) => {
				let frame: Frame | null = null;
				while (frame === null) {
					runtime.signal.throwIfAborted();
					const doc = await runtime.snapshot(EpisodeDoc, runtime.conversationId, context);
					if (doc === undefined || !wanted(doc, task.input)) {
						await runtime.commit(() => completed("replaced"), context);
						return;
					}
					frame = await nextFrame(game, task.input.afterFrameId, clock, config.frameWaitMs).catch(() => null);
					if (frame === null) await Promise.race([clock.sleep(BRIDGE_RETRY_MS), aborted(runtime.signal)]);
				}
				const seen = frame;
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "ask", frame: frameMeta(seen), png: Buffer.from(seen.png).toString("base64") } }), context);
			},

			ask: async (task, runtime, context) => {
				const { frame, png } = task.state.checkpoint;
				const doc = await runtime.snapshot(EpisodeDoc, runtime.conversationId, context);
				if (doc === undefined || !wanted(doc, task.input)) {
					await runtime.commit(() => completed("replaced"), context);
					return;
				}
				const request = buildRequest(model, prompts, { objective: doc.objective, memory: doc.memory, owner: task.input.steer, image: Buffer.from(png, "base64") });
				const startedAtMs = clock.now();
				const limit = AbortSignal.timeout(config.callLimitMs);
				let answer: Omit<Answer, "latencyMs">;
				try {
					const reply = await brain(request, AbortSignal.any([runtime.signal, limit]));
					answer = { text: reply.text, usage: reply.usage, error: null, timedOut: false };
				} catch (error) {
					runtime.signal.throwIfAborted();
					const failure = error as Error;
					const timedOut = limit.aborted;
					answer = { text: "", usage: null, error: timedOut ? `timeout: ${failure.name}` : `${failure.name}: ${failure.message}`.slice(0, 300), timedOut };
				}
				const latencyMs = clock.now() - startedAtMs;
				await runtime.commit(
					() => ({ status: "running", checkpoint: { phase: "act", frame, frameBytes: Buffer.from(png, "base64").length, answer: { ...answer, latencyMs } } }),
					context,
				);
			},

			act: async (task, runtime, context) => {
				const { frame, frameBytes, answer } = task.state.checkpoint;
				const action: Action = answer.error === null ? parseAction(answer.text) : stop("");
				const dropped = answer.latencyMs > config.callLimitMs;
				const line: LogLine = {
					t: localIso(clock.now()),
					frame_id: frame.id,
					frame_age_ms: Math.round(frame.ageMsAtFetch),
					dropped_stale: dropped,
					timeout: answer.timedOut,
					control: action.control,
					amount: action.amount,
					reason: action.reason,
					latency_ms: Math.round(answer.latencyMs),
					usage: answer.usage,
					thinking_tokens: thinkingTokens(answer.usage),
					error: answer.error,
					frame_bytes: frameBytes,
					step: 0,
				};
				let release = false;
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(EpisodeDoc, runtime.conversationId);
					if (doc.outcome !== null) return completed("ended");
					if (doc.round !== task.input.round) {
						doc.lines.push({ ...line, step: doc.step, dropped_stale: true, superseded: true });
						return completed("replaced");
					}
					doc.step += 1;
					const id = doc.step;
					doc.lines.push({ ...line, step: id });
					if (answer.error !== null || dropped) {
						release = answer.error !== null;
						await continueFrom(tx, doc, runtime.conversationId, frame.id);
						return completed(answer.error !== null ? "failed" : "dropped");
					}
					doc.memory = [...doc.memory, { control: action.control, amount: action.amount, reason: action.reason }].slice(-MEMORY_STEPS);
					if (action.control === "done") {
						doc.outcome = "reached";
						doc.action = null;
						release = true;
						return completed("done");
					}
					const running: RunningAction = { id, control: action.control, amount: action.amount, startedAtMs: clock.now() };
					doc.action = running;
					return { status: "running", checkpoint: { phase: "send", pulse: { id, request: inputBody(action), moveMs: pulseMs(action), frameId: frame.id } } };
				}, context);
				if (release) await game.sendInput({ release_all: true }).catch(() => undefined);
			},

			send: async (task, runtime, context) => {
				const { pulse } = task.state.checkpoint;
				let current = true;
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(EpisodeDoc, runtime.conversationId);
					current = doc.action?.id === pulse.id && doc.outcome === null;
					return current ? { status: "running", checkpoint: { phase: "sending", pulse } } : completed("replaced");
				}, context);
				if (!current) return;
				let error: string | null = null;
				await game.sendInput(pulse.request).catch((e: Error) => {
					error = `send ${e.name}: ${e.message}`.slice(0, 300);
				});
				const sentAtMs = clock.now();
				await runtime.commit(async (tx) => {
					if (error !== null) {
						const doc = await tx.doc(EpisodeDoc, runtime.conversationId);
						const failed = doc.lines.findLast((l) => l.step === pulse.id);
						if (failed !== undefined) failed.error = error;
					}
					return { status: "running", checkpoint: { phase: "wait", pulse, sentAtMs, error } };
				}, context);
			},

			sending: async (task, runtime, context) => {
				const { pulse } = task.state.checkpoint;
				const sentAtMs = clock.now();
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait", pulse, sentAtMs, error: null } }), context);
			},

			wait: async (task, runtime, context) => {
				const { pulse, sentAtMs, error } = task.state.checkpoint;
				const until = sentAtMs + (error === null ? pulse.moveMs + config.settleMs : 0);
				await Promise.race([clock.sleep(Math.max(0, until - clock.now())), aborted(runtime.signal)]);
				runtime.signal.throwIfAborted();
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "report", pulse } }), context);
			},

			report: async (task, runtime, context) => {
				const { pulse } = task.state.checkpoint;
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(EpisodeDoc, runtime.conversationId);
					if (doc.action?.id !== pulse.id || doc.outcome !== null) return completed("replaced");
					doc.action = null;
					await continueFrom(tx, doc, runtime.conversationId, pulse.frameId);
					return completed("sent");
				}, context);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
	return step;
}
