import { defineTask, type JsonObject, type NextTaskState, type TaskOutcome, type Tx } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { type FrameMeta, frameMeta, type Frame, nextFrame } from "./bridge.ts";
import type { Deps } from "./config.ts";
import { type InputBody, inputBody, parseReply, pulseMs, stop } from "./controls.ts";
import { EpisodeDoc, type EpisodeState, type LogLine, type RunningAction, type Steer } from "./episode.ts";
import { type ActTrace, localIso, phasesOf, thinkingTokens } from "./log.ts";
import { buildRequest, ModelError, type Reply } from "./model.ts";
import { MEMORY_STEPS } from "./prompt.ts";
import { type CallError, type FrameRef, redactRequest, replyMeta, type ReplyMeta, steerLog } from "./runlog.ts";
import { ownerText } from "./steer.ts";

export const STEP_TASK = "clef.step";

/** `round` ties the step to the owner messages seen so far. `steer` is what the owner said, to put in this step's request. */
export type StepInput = { round: number; afterFrameId: number | null; steer: Steer[] };

type Answer = { text: string; usage: JsonObject | null; error: string | null; timedOut: boolean; latencyMs: number; meta: ReplyMeta; call: string };

/** What a sent action has to do, the frame it was decided on, and the times of the phases before it. */
export type PulseJob = { id: number; request: InputBody; moveMs: number; frameId: number; frameFetchedAtMs: number; frameAgeMs: number; trace: ActTrace };

type SeeTrace = { seeStartMs: number; seeEndMs: number };

/**
 * One decision and its pulse. `see` fetches a new frame, `ask` makes the model call, `act` turns the reply into a log line and
 * a pulse, and the rest carries the pulse out. Every phase commits a checkpoint, so a restart repeats at most the model call.
 * `sending` is the intent, committed before the request goes out: a crash in it leaves it unknown whether the pulse was
 * sent, so recovery assumes it was (at most once). A held key expires on its own.
 */
export type StepState =
	| { phase: "see" }
	| { phase: "ask"; frame: FrameMeta; png: string; ref: FrameRef; trace: SeeTrace }
	| { phase: "act"; frame: FrameMeta; frameBytes: number; answer: Answer; ref: FrameRef; trace: SeeTrace & { askStartMs: number; askEndMs: number } }
	| { phase: "send"; pulse: PulseJob }
	| { phase: "sending"; pulse: PulseJob }
	| { phase: "wait"; pulse: PulseJob; sendStartMs: number; sentAtMs: number; error: string | null }
	| { phase: "report"; pulse: PulseJob; sendStartMs: number; sentAtMs: number; waitEndMs: number };

export type StepResult = "sent" | "dropped" | "failed" | "done" | "replaced" | "ended";

const completed = (result: StepResult): NextTaskState<StepState, StepResult> => ({ status: "terminal", outcome: { status: "completed", result } as TaskOutcome<StepResult> });

/** The step still counts: nobody ended the episode and no owner message replaced it. */
const wanted = (doc: Readonly<EpisodeState>, input: StepInput): boolean => doc.outcome === null && doc.round === input.round;

/** Settles when the signal fires, so a sleep on an injected clock does not hold up an abort. */
const aborted = (signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));

const BRIDGE_RETRY_MS = 100;

/** The failure of a model call as the call log keeps it: whole, with the status and body of a refusal. */
const callError = (error: Error): CallError =>
	error instanceof ModelError ? { name: error.name, message: error.message, status: error.status, body: error.body } : { name: error.name, message: error.message, status: null, body: null };

export function createStepTask({ game, clock, config, brain, model, prompts, recorder }: Deps) {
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
		version: 2,
		initial: () => ({ phase: "see" }),
		phases: {
			see: async (task, runtime, context) => {
				const seeStartMs = clock.now();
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
				const ref = recorder.saveFrame(seen);
				const trace = { seeStartMs, seeEndMs: clock.now() };
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "ask", frame: frameMeta(seen), png: Buffer.from(seen.png).toString("base64"), ref, trace } }), context);
			},

			ask: async (task, runtime, context) => {
				const { frame, png, ref, trace } = task.state.checkpoint;
				const doc = await runtime.snapshot(EpisodeDoc, runtime.conversationId, context);
				if (doc === undefined || !wanted(doc, task.input)) {
					await runtime.commit(() => completed("replaced"), context);
					return;
				}
				const image = Buffer.from(png, "base64");
				const request = buildRequest(model, prompts, { objective: doc.objective, memory: doc.memory, owner: task.input.steer.map((s) => ownerText(s.line)), image });
				const askStartMs = clock.now();
				const limit = AbortSignal.timeout(config.callLimitMs);
				let reply: Reply | null = null;
				let failure: Error | null = null;
				try {
					reply = await brain(request, AbortSignal.any([runtime.signal, limit]));
				} catch (error) {
					failure = error as Error;
				}
				const askEndMs = clock.now();
				const latencyMs = askEndMs - askStartMs;
				const timedOut = failure !== null && limit.aborted;
				const meta = replyMeta(reply?.response);
				const call = crypto.randomUUID().slice(0, 8);
				recorder.call({
					call,
					round: task.input.round,
					frame_id: frame.id,
					frame: ref,
					frame_age_fetch_ms: Math.round(frame.ageMsAtFetch),
					frame_age_ask_ms: Math.round(frame.ageMsAtFetch + askStartMs - frame.fetchedAtMs),
					started_at: localIso(askStartMs),
					ended_at: localIso(askEndMs),
					latency_ms: Math.round(latencyMs),
					steer: steerLog(task.input.steer),
					request: redactRequest(request, ref),
					response: reply?.response ?? null,
					reply_text: reply?.text ?? null,
					usage: reply?.usage ?? null,
					stop_reason: meta.stopReason,
					model_id: meta.modelId,
					request_id: meta.requestId ?? (failure instanceof ModelError ? (failure.headers["request-id"] ?? null) : null),
					message_id: meta.messageId,
					thinking_summary: meta.thinkingSummary,
					error: failure === null ? null : callError(failure),
					timed_out: timedOut,
				});
				let answer: Omit<Answer, "latencyMs" | "meta" | "call">;
				if (failure === null) {
					answer = { text: reply!.text, usage: reply!.usage, error: null, timedOut: false };
				} else {
					runtime.signal.throwIfAborted();
					answer = { text: "", usage: null, error: timedOut ? `timeout: ${failure.name}` : `${failure.name}: ${failure.message}`.slice(0, 300), timedOut };
				}
				await runtime.commit(
					() => ({
						status: "running",
						checkpoint: { phase: "act", frame, frameBytes: image.length, ref, trace: { ...trace, askStartMs, askEndMs }, answer: { ...answer, latencyMs, meta, call } },
					}),
					context,
				);
			},

			act: async (task, runtime, context) => {
				const { frame, frameBytes, answer, ref, trace } = task.state.checkpoint;
				const parsed = answer.error === null ? parseReply(answer.text) : { action: stop(""), error: null };
				const { action } = parsed;
				const dropped = answer.latencyMs > config.callLimitMs;
				let release = false;
				let superseded = false;
				await runtime.commit(async (tx) => {
					const actAtMs = clock.now();
					const line: LogLine = {
						t: localIso(actAtMs),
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
						call: answer.call,
						frame_file: ref.file,
						frame_sha256: ref.sha256,
						stop_reason: answer.meta.stopReason,
						model_id: answer.meta.modelId,
						request_id: answer.meta.requestId,
						parse_error: parsed.error,
						thinking_summary: answer.meta.thinkingSummary,
						steer: steerLog(task.input.steer),
						phases: phasesOf({ ...trace, actAtMs }, frame),
					};
					const doc = await tx.doc(EpisodeDoc, runtime.conversationId);
					if (doc.outcome !== null) return completed("ended");
					if (doc.round !== task.input.round) {
						superseded = true;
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
					const running: RunningAction = { id, control: action.control, amount: action.amount, startedAtMs: actAtMs };
					doc.action = running;
					const pulse: PulseJob = { id, request: inputBody(action), moveMs: pulseMs(action), frameId: frame.id, frameFetchedAtMs: frame.fetchedAtMs, frameAgeMs: frame.ageMsAtFetch, trace: { ...trace, actAtMs } };
					return { status: "running", checkpoint: { phase: "send", pulse } };
				}, context);
				if (superseded) recorder.event("superseded", { call: answer.call, frame_id: frame.id });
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
				const sendStartMs = clock.now();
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
					return { status: "running", checkpoint: { phase: "wait", pulse, sendStartMs, sentAtMs, error } };
				}, context);
			},

			sending: async (task, runtime, context) => {
				const { pulse } = task.state.checkpoint;
				const sentAtMs = clock.now();
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait", pulse, sendStartMs: sentAtMs, sentAtMs, error: null } }), context);
			},

			wait: async (task, runtime, context) => {
				const { pulse, sendStartMs, sentAtMs, error } = task.state.checkpoint;
				const until = sentAtMs + (error === null ? pulse.moveMs + config.settleMs : 0);
				await Promise.race([clock.sleep(Math.max(0, until - clock.now())), aborted(runtime.signal)]);
				runtime.signal.throwIfAborted();
				const waitEndMs = clock.now();
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "report", pulse, sendStartMs, sentAtMs, waitEndMs } }), context);
			},

			report: async (task, runtime, context) => {
				const { pulse, sendStartMs, sentAtMs, waitEndMs } = task.state.checkpoint;
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(EpisodeDoc, runtime.conversationId);
					if (doc.action?.id !== pulse.id || doc.outcome !== null) return completed("replaced");
					const line = doc.lines.findLast((l) => l.step === pulse.id);
					if (line !== undefined) {
						line.phases = phasesOf(pulse.trace, { fetchedAtMs: pulse.frameFetchedAtMs, ageMsAtFetch: pulse.frameAgeMs }, { sendStartMs, sentAtMs, waitEndMs, reportAtMs: clock.now() });
					}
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
