import type { Message } from "@earendil-works/pi-ai";
import type { CompactionPolicy } from "@earendil-works/pi-durable";
import { describeIntent } from "./describe.ts";
import type { AgentSession } from "./domain.ts";
import type { Instant } from "./ids.ts";
import { isGameScreen, renderScreenState } from "./screen.ts";
import { reminderText } from "./reduce.ts";

/** How the agent's conversation is compacted. Every number can be changed; the defaults assume a 1M window and a soft line near 55%. */
export type CompactionConfig = {
	/** The model's context window in tokens. */
	contextWindow: number;
	/** When the agent is idle and the context passes this fraction of the window, compact early. */
	softFraction: number;
	/** Room kept free for the answer. A request waits to compact only above `contextWindow - reserveTokens`. */
	reserveTokens: number;
	/** Roughly how much recent conversation a summary keeps word for word. */
	keepRecentTokens: number;
	/** A background summary starts this far below the hard line, and is placed at the next turn boundary. */
	backgroundTokens: number;
	/** Health that dropped this recently counts as a hazard in view. */
	hazardMs: number;
	/** No second early compaction within this time of the last. */
	minIntervalMs: number;
	/** The most pictures kept in a request. */
	keepImages: number;
};

export const DEFAULT_COMPACTION: CompactionConfig = {
	contextWindow: 1_000_000,
	softFraction: 0.55,
	reserveTokens: 64_000,
	keepRecentTokens: 40_000,
	backgroundTokens: 120_000,
	hazardMs: 10_000,
	minIntervalMs: 60_000,
	keepImages: 4,
};

/** The agent is busy when it is moving, holding an input, in a menu, or just got hurt. Then a compaction waits for a turn boundary. */
export function isBusy(state: AgentSession, now: Instant, config: CompactionConfig): boolean {
	const { control } = state;
	const acting = control.action !== null && control.action.kind !== "terminal";
	const hurt = state.lastDamageAt !== null && now - state.lastDamageAt < config.hazardMs;

	return acting || control.owner !== "none" || control.instruction !== null || !isGameScreen(state.screen.kind) || hurt || state.mode === "recovering" || state.mode === "disconnected";
}

/** The settings pi-durable reads at every use. The soft threshold is ours; the blocking and background thresholds are its own. */
export const piPolicy = (config: CompactionConfig): CompactionPolicy => ({ enabled: true, reserveTokens: config.reserveTokens, keepRecentTokens: config.keepRecentTokens, backgroundTokens: config.backgroundTokens });

export const softLine = (config: CompactionConfig): number => Math.round(config.contextWindow * config.softFraction);

/** Whether to compact now, by the agent's own timing: idle, over the soft line, and not too soon after the last. */
export function shouldCompactEarly(state: AgentSession, contextTokens: number, now: Instant, lastCompactedAt: number | null, config: CompactionConfig): boolean {
	if (contextTokens < softLine(config)) return false;

	if (lastCompactedAt !== null && now - lastCompactedAt < config.minIntervalMs) return false;

	return !isBusy(state, now, config);
}

export const SUMMARY_MARK = "[Summary of the earlier conversation]";

const DIGEST_MARK = "What happened before:";

const MAX_NARRATION = 40;

const NARRATION_WIDTH = 220;

const KEPT_DIGEST = 2000;

const textOf = (message: Message): string => {
	if (message.role === "toolResult") return message.content.map((b) => (b.type === "text" ? b.text : "")).join(" ");

	if (typeof message.content === "string") return message.content;

	return message.content.map((b) => (b.type === "text" ? b.text : "")).join(" ");
};

/** What the agent said and did in the stretch being replaced: its own narration, and how many events and tool calls there were. */
function digest(messages: readonly Message[]): string {
	let events = 0;
	let calls = 0;
	const narration: string[] = [];
	let earlier = "";

	for (const message of messages) {
		if (message.role === "user") {
			const body = textOf(message);

			if (body.startsWith(SUMMARY_MARK)) earlier = body.split(DIGEST_MARK)[1]?.trim().slice(0, KEPT_DIGEST) ?? "";
			else events += 1;
		} else if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") calls += 1;
				else if (block.type === "text" && block.text.trim() !== "") narration.push(block.text.trim().replace(/\s+/g, " ").slice(0, NARRATION_WIDTH));
			}
		}
	}

	const lines = [`${events} events and ${calls} tool calls were summarized here.`];

	if (earlier !== "") lines.push(`Before that: ${earlier}`);

	if (narration.length > 0) lines.push("What you said as you went, oldest first:", ...narration.slice(-MAX_NARRATION).map((n) => `- ${n}`));

	return lines.join("\n");
}

/**
 * The summary that replaces the old part of the conversation. It heads the new conversation, so everything the agent must not lose is
 * here and copied, not rewritten: the notes and the owner messages it has not handled, word for word, then any action in flight, the latest
 * failures and the screen. The earlier narration follows, shortened. The old pictures are gone: they are dropped before any text.
 */
export function buildSummary(state: AgentSession, messages: readonly Message[], now: Instant): string {
	const { control } = state;
	const lines = [SUMMARY_MARK, reminderText(state)];
	const running = control.action !== null && control.action.kind !== "terminal" ? control.action.action : null;

	if (running !== null) {
		lines.push(`An input is running: ${running.id} (${describeIntent(running.proposal.intent)}), under generation ${control.fence}, ending in ${Math.max(0, Math.round(running.validUntil - now))} ms. It was not interrupted by this compaction.`);
	}

	if (control.instruction !== null) lines.push(`Your movement instruction "${control.instruction.text}" is active and the movement controller has taken ${control.steps.count} steps under it.`);

	if (control.owner === "gui") lines.push(`The GUI controller has the input${control.gui.instruction === null ? "" : `, asked to: ${control.gui.instruction}`}.`);

	if (state.recent.length > 0) lines.push("The latest outcomes and failures:", ...state.recent.slice(-6).map((r) => `- ${r}`));
	lines.push(`Mode: ${state.mode}. ${renderScreenState(state.screen)}`);
	lines.push(`${DIGEST_MARK}\n${digest(messages)}`);

	return lines.join("\n");
}
