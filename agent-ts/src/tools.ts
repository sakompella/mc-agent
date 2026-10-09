import { defineExtension, defineTool, GenerationTask, hook, section, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { frameMeta, isStale } from "./bridge.ts";
import { type Deps, DEFAULT_LOOP } from "./config.ts";
import { type Action, ActParams, CONTROLS, inputBody, parseAct, PULSE_MS, pulseMs, TURN_DEG } from "./controls.ts";
import { elideOldFrames } from "./context.ts";
import { EpisodeDoc, type EpisodeState, type Outcome, type RunningAction } from "./episode.ts";
import { nudgeText, runningResult } from "./events.ts";
import { createPulseTask, type PulseInput } from "./pulse.ts";

export { DEFAULT_LOOP, type LoopConfig } from "./config.ts";

export const SYSTEM_PROMPT = `You control a Minecraft player from first-person screenshots. The objective and the first screenshot arrive in the first message.
Controls: ${CONTROLS.join(", ")}.
- Moving controls (forward, jump_forward, strafe_left, strafe_right, back_off) need duration_ms, one of ${PULSE_MS.join(", ")}.
- turn_left and turn_right need turn_deg, one of ${TURN_DEG.join(", ")}.
- stop, close_menu and respawn need nothing else. close_menu closes an open inventory or menu. A "You Died" death screen needs respawn, because close_menu does not respawn.
- Call done only when you have reached the objective. That ends the episode.
Stay out of lava and water and avoid dropping into pits.

Nothing blocks. act answers at once with "running: <control>, id N" and the player carries it out in the background. When it finishes you get a new message, "done: id N, ...", with the newest screenshot. Do not wait, poll or ask for it: after you call act, end your turn. You are called again when something happens.
Each act has an id. A newer act replaces the one still running: the keys are released and the old id never reports. Use stop to cancel one.
Messages can also arrive at any time from the owner. A line that starts with "New objective" replaces the objective. Each carries the newest screenshot.
Call act once per turn. Only the newest screenshots stay in your context, in steps. The "running" and "done" lines are your record of earlier steps.`;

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
};

type Decision = {
	/** Tells the first run of a call from a rerun after a crash. */
	token: string;
	step: number;
	startedAtMs: number;
	verdict: "send" | "stale" | "end";
	endOutcome: Outcome | null;
};

const text = (value: string) => ({ type: "text" as const, text: value });
const image = (png: Uint8Array) => ({ type: "image" as const, data: Buffer.from(png).toString("base64"), mimeType: "image/png" as const });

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

type Call = { control: string; amount: number | null; reason: string };

/** What the call says about itself and the frame it was decided on. The log lines are made from this. */
const detailsOf = (call: Call, decision: Decision, state: Readonly<EpisodeState>, extra: Partial<StepDetails> = {}): StepDetails => ({
	kind: "step",
	step: decision.step,
	atMs: decision.startedAtMs,
	control: call.control,
	amount: call.amount,
	reason: call.reason,
	frameId: state.frame?.id ?? null,
	frameAgeMs: Math.round(state.frame?.ageMsAtFetch ?? 0),
	latencyMs: state.frame === null ? 0 : Math.round(decision.startedAtMs - state.frame.fetchedAtMs),
	dropped: decision.verdict === "stale",
	error: null,
	...extra,
});

type Api = ToolExecutionApi;

/** Read the episode, decide what this call may do, and remember the decision so a rerun after a crash repeats it. */
async function decision(deps: Deps, api: Api, context: Context): Promise<{ state: Readonly<EpisodeState>; decision: Decision }> {
	const state = await api.snapshot(EpisodeDoc, api.conversationId, context);
	if (state === undefined) throw new Error("episode document missing");
	const token = crypto.randomUUID();
	const candidate = decide(state, deps.clock.now(), token, deps.config.staleLimitMs);
	return { state, decision: await api.memo<Decision>("decision", candidate, context) };
}

async function endEpisode(deps: Deps, api: Api, context: Context, outcome: Outcome, step: number): Promise<void> {
	await api.commit(async (tx) => {
		const doc = await tx.doc(EpisodeDoc, api.conversationId);
		doc.outcome ??= outcome;
		doc.action = null;
		doc.step = Math.max(doc.step, step);
	}, context);
	await deps.game.sendInput({ release_all: true }).catch(() => undefined);
}

export function createEpisodeExtension(deps: Deps) {
	const { game, clock, config } = deps;
	const pulse = createPulseTask(deps);

	/** The model's act: validate, record, start the pulse in the background and answer at once. */
	async function act(action: Action, api: Api, context: Context): Promise<ToolExecutionResult> {
		const { state, decision: d } = await decision(deps, api, context);
		const call: Call = { control: action.control, amount: action.amount, reason: action.reason };
		if (d.verdict === "end") {
			const outcome = d.endOutcome ?? "time";
			await endEpisode(deps, api, context, outcome, d.step);
			return { content: [text(`The episode is over (${outcome}).`)], details: detailsOf(call, d, state), control: { terminate: true } };
		}
		if (d.verdict === "stale") {
			const frame = await game.newestFrame().catch(() => null);
			await api.commit(async (tx) => {
				const doc = await tx.doc(EpisodeDoc, api.conversationId);
				doc.step = Math.max(doc.step, d.step);
				if (frame !== null) doc.frame = frameMeta(frame);
			}, context);
			const seconds = state.frame === null ? "0" : ((d.startedAtMs - state.frame.fetchedAtMs) / 1000).toFixed(1);
			const heading = `Not executed. Your decision came ${seconds} s after the frame, so the scene may have changed. Choose again from this frame.`;
			return { content: frame === null ? [text(heading)] : [text(heading), image(frame.png)], details: detailsOf(call, d, state) };
		}
		const running: RunningAction = { id: d.step, control: action.control, amount: action.amount, startedAtMs: d.startedAtMs };
		const input: PulseInput = {
			id: d.step,
			control: action.control,
			amount: action.amount,
			request: inputBody(action),
			moveMs: pulseMs(action),
			afterFrameId: state.frame?.id ?? null,
		};
		const replaced = await api.commit(async (tx) => {
			const doc = await tx.doc(EpisodeDoc, api.conversationId);
			if (doc.step >= d.step) return null;
			const previous = doc.action === null ? null : { ...doc.action };
			doc.step = d.step;
			doc.action = running;
			await tx.createTask(pulse, input, { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true });
			return previous;
		}, context);
		return { content: [text(runningResult(running, replaced, d.startedAtMs))], details: detailsOf(call, d, state), control: { terminate: true } };
	}

	async function done(reason: string, api: Api, context: Context): Promise<ToolExecutionResult> {
		const { state, decision: d } = await decision(deps, api, context);
		const call: Call = { control: "done", amount: null, reason };
		const outcome: Outcome = d.verdict === "end" ? (d.endOutcome ?? "time") : "reached";
		await endEpisode(deps, api, context, outcome, d.step);
		const message = outcome === "reached" ? "Episode ended: you reported the objective reached." : `The episode is over (${outcome}).`;
		return { content: [text(message)], details: detailsOf(call, d, state), control: { terminate: true } };
	}

	const actTool = defineTool({
		name: "act",
		description:
			"Send one bounded control to the player. It never blocks: it returns at once with \"running: <control>, id N\" and the player carries it out in the background. " +
			"When it finishes, a message \"done: id N\" arrives with the newest screenshot. Do not wait or poll. " +
			"A newer act replaces the one still running: the keys are released and the older id never reports. stop cancels without moving.",
		parameters: ActParams,
		replay: "safe",
		executionMode: "sequential",
		execute: async (args, api, context) => {
			const parsed = parseAct(args);
			const result = await act(parsed.action, api, context);
			if (parsed.ok) return result;
			return { ...result, content: [text(`Invalid action (${parsed.why}); treated as stop.`), ...(result.content ?? [])] };
		},
	});
	const doneTool = defineTool({
		name: "done",
		description: "End the episode because the objective is reached. Cancels any running act.",
		parameters: Type.Object({ reason: Type.String({ description: "One short line." }) }),
		replay: "safe",
		executionMode: "sequential",
		execute: (args, api, context) => done(args.reason, api, context),
	});

	return defineExtension({
		name: "clef-episode",
		tools: [actTool, doneTool],
		tasks: [pulse],
		sections: [section("rules", () => SYSTEM_PROMPT, { tag: false })],
		hooks: [
			hook(GenerationTask, {
				beforeRequest: ({ messages }) => ({ messages: elideOldFrames(messages, config.frameWindow) }),
				onYield: async (_answer, api, context) => {
					const state = await api.snapshot(EpisodeDoc, api.conversationId, context);
					if (state === undefined || state.action !== null || endOf(state, clock.now()) !== null) return undefined;
					return { continue: nudgeText };
				},
			}),
		],
	});
}
