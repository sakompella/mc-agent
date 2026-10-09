import { defineExtension, defineTool, GenerationTask, hook, section, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { type Clock, type Frame, frameAgeMs, frameMeta, type Game, isStale, nextFrame } from "./bridge.ts";
import { type Action, ActParams, CONTROLS, type InputBody, inputBody, parseAct, PULSE_MS, pulseMs, TURN_DEG } from "./controls.ts";
import { keepRecentFrames } from "./context.ts";
import { EpisodeDoc, type EpisodeState, type Outcome } from "./episode.ts";

export type LoopConfig = {
	/** A decision older than this, counted from the frame it was made on, is not sent. */
	staleLimitMs: number;
	/** Wait after a pulse so the next frame shows its result. */
	settleMs: number;
	frameWaitMs: number;
	/** Images kept in each request. */
	keepFrames: number;
};
export const DEFAULT_LOOP: LoopConfig = { staleLimitMs: 8000, settleMs: 150, frameWaitMs: 3000, keepFrames: 2 };

export const SYSTEM_PROMPT = `You control a Minecraft player from first-person screenshots. The objective and the first screenshot arrive in the first message. Each act result brings the next screenshot.
Only the newest two screenshots stay in your context. The "Executed ..." lines in act results are your record of earlier steps.
Call act exactly once per turn. The player stands still while you think.
Controls: ${CONTROLS.join(", ")}.
- Moving controls (forward, jump_forward, strafe_left, strafe_right, back_off) need duration_ms, one of ${PULSE_MS.join(", ")}.
- turn_left and turn_right need turn_deg, one of ${TURN_DEG.join(", ")}.
- stop, close_menu and respawn need nothing else. close_menu closes an open inventory or menu. A "You Died" death screen needs respawn, because close_menu does not respawn.
- Call done only when you have reached the objective. That ends the episode.
Stay out of lava and water and avoid dropping into pits.`;

/** What a step records in its tool result. `log.ts` turns these into the JSONL lines. */
export type StepDetails = {
	kind: "step";
	step: number;
	atMs: number;
	control: string;
	amount: number | null;
	reason: string;
	frameId: number | null;
	frameAgeMs: number;
	latencyMs: number;
	dropped: boolean;
	error: string | null;
	nextFrameId: number | null;
};

type Decision = {
	/** Tells the first run of a call from a rerun after a crash. */
	token: string;
	step: number;
	startedAtMs: number;
	verdict: "send" | "stale" | "end";
	endOutcome: Outcome | null;
};

type Deps = { game: Game; clock: Clock; config: LoopConfig };

const text = (value: string) => ({ type: "text" as const, text: value });
const image = (frame: Frame) => ({ type: "image" as const, data: Buffer.from(frame.png).toString("base64"), mimeType: "image/png" });

function endOf(state: Readonly<EpisodeState>, nowMs: number): Outcome | null {
	if (state.outcome !== null) return state.outcome;
	if (nowMs >= state.deadlineMs) return "time";
	if (state.step >= state.maxSteps) return "steps";
	return null;
}

function decide(state: Readonly<EpisodeState>, nowMs: number, token: string, staleLimitMs: number): Decision {
	const base = { token, step: state.step + 1, startedAtMs: nowMs };
	const endOutcome = endOf(state, nowMs);
	if (endOutcome !== null) return { ...base, verdict: "end", endOutcome };
	const stale = state.frame !== null && isStale(state.frame, nowMs, staleLimitMs);
	return { ...base, verdict: stale ? "stale" : "send", endOutcome: null };
}

/** What one tool call does to the game. `done` sends nothing and ends the episode. */
type Step = { control: string; amount: number | null; reason: string; request: InputBody | null; moveMs: number; finishes: boolean };

const stepOf = (action: Action): Step => ({
	control: action.control,
	amount: action.amount,
	reason: action.reason,
	request: inputBody(action),
	moveMs: pulseMs(action),
	finishes: false,
});
const doneStep = (reason: string): Step => ({ control: "done", amount: null, reason, request: null, moveMs: 0, finishes: true });

/**
 * One decision on the frame the model last saw. The decision is memoised before anything is sent, so a rerun after a
 * crash never sends the same pulse twice: the first run may or may not have sent it, and a held key expires on its own.
 */
async function runStep(step: Step, deps: Deps, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> {
	const { game, clock, config } = deps;
	const state = await api.snapshot(EpisodeDoc, api.conversationId, context);
	if (state === undefined) throw new Error("episode document missing");
	const token = crypto.randomUUID();
	const candidate = decide(state, clock.now(), token, config.staleLimitMs);
	const decision = await api.memo<Decision>(`step-${candidate.step}`, candidate, context);
	const firstRun = decision.token === token;
	const decidedOn = state.frame;
	const detail = (extra: Partial<StepDetails>): StepDetails => ({
		kind: "step",
		step: decision.step,
		atMs: decision.startedAtMs,
		control: step.control,
		amount: step.amount,
		reason: step.reason,
		frameId: decidedOn?.id ?? null,
		frameAgeMs: Math.round(decidedOn?.ageMsAtFetch ?? 0),
		latencyMs: decidedOn === null ? 0 : Math.round(decision.startedAtMs - decidedOn.fetchedAtMs),
		dropped: decision.verdict === "stale",
		error: null,
		nextFrameId: null,
		...extra,
	});

	if (decision.verdict === "end") {
		const outcome = decision.endOutcome ?? "time";
		await api.commit(async (tx) => {
			const doc = await tx.doc(EpisodeDoc, api.conversationId);
			doc.outcome ??= outcome;
			doc.step = decision.step;
		}, context);
		await game.sendInput({ release_all: true }).catch(() => undefined);
		return { content: [text(`The episode is over (${outcome}).`)], details: detail({}), control: { terminate: true } };
	}

	let error: string | null = null;
	const sends = decision.verdict === "send";
	if (sends && firstRun && step.request !== null) {
		try {
			await game.sendInput(step.request);
		} catch (e) {
			error = `send ${(e as Error).name}: ${(e as Error).message}`.slice(0, 300);
		}
	}
	if (sends && !step.finishes && error === null) await clock.sleep(step.moveMs + config.settleMs);

	if (sends && step.finishes) {
		await api.commit(async (tx) => {
			const doc = await tx.doc(EpisodeDoc, api.conversationId);
			doc.outcome = "reached";
			doc.step = decision.step;
		}, context);
		await game.sendInput({ release_all: true }).catch(() => undefined);
		return { content: [text("Episode ended: you reported the objective reached.")], details: detail({}), control: { terminate: true } };
	}

	const frame = await nextFrame(game, decidedOn?.id ?? null, clock, config.frameWaitMs).catch((e: Error) => {
		error ??= `frame ${e.name}: ${e.message}`.slice(0, 300);
		return null;
	});
	await api.commit(async (tx) => {
		const doc = await tx.doc(EpisodeDoc, api.conversationId);
		doc.step = decision.step;
		if (frame !== null) doc.frame = frameMeta(frame);
	}, context);

	const heading = decision.verdict === "stale"
		? `Not executed. Your decision came ${(detailLatencySeconds(decision, decidedOn))} s after the frame, so the scene may have changed. Choose again from this frame.`
		: `Executed ${step.control}${step.amount === null ? "" : ` ${step.amount}`}.`;
	const body = frame === null ? [text(`${heading} No new frame arrived. Try again.`)] : [text(`${heading} Next frame:`), image(frame)];
	return {
		content: body,
		isError: error !== null,
		details: detail({ error, nextFrameId: frame?.id ?? null }),
	};
}

const detailLatencySeconds = (decision: Decision, frame: Readonly<{ fetchedAtMs: number }> | null): string =>
	frame === null ? "0" : ((decision.startedAtMs - frame.fetchedAtMs) / 1000).toFixed(1);

export function createEpisodeExtension(deps: Deps) {
	const act = defineTool({
		name: "act",
		description: "Send one bounded control to the player. Returns the next screenshot.",
		parameters: ActParams,
		replay: "safe",
		executionMode: "sequential",
		execute: async (args, api, context) => {
			const parsed = parseAct(args);
			const result = await runStep(stepOf(parsed.action), deps, api, context);
			if (parsed.ok) return result;
			return { ...result, content: [text(`Invalid action (${parsed.why}); treated as stop.`), ...(result.content ?? [])] };
		},
	});
	const done = defineTool({
		name: "done",
		description: "End the episode because the objective is reached.",
		parameters: Type.Object({ reason: Type.String({ description: "One short line." }) }),
		replay: "safe",
		executionMode: "sequential",
		execute: (args, api, context) => runStep(doneStep(args.reason), deps, api, context),
	});

	return defineExtension({
		name: "clef-episode",
		tools: [act, done],
		sections: [section("rules", () => SYSTEM_PROMPT, { tag: false })],
		hooks: [
			hook(GenerationTask, {
				beforeRequest: ({ messages }) => ({ messages: keepRecentFrames(messages, deps.config.keepFrames) }),
				onYield: async (_answer, api, context) => {
					const state = await api.snapshot(EpisodeDoc, api.conversationId, context);
					if (state === undefined || endOf(state, deps.clock.now()) !== null) return undefined;
					return { continue: "Call act to choose the next control, or done if the objective is reached." };
				},
			}),
		],
	});
}
