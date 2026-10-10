import type { ActivityId, ControlFence, Instant, MemoryId, MessageId } from "./ids.ts";
import { elapsed } from "./ids.ts";
import type {
	ActivityState,
	HistoryLine,
	RequestSize,
	DecisionBasis,
	ImageRef,
	Mode,
	ObservationMeta,
	PlayerProfile,
	PlayerSession,
	Screen,
	WakeReason,
	Commitment,
	MemoryEntry,
	MotorCapability,
} from "./domain.ts";
import { digestOf } from "./digest.ts";
import { estimateTokens, renderMemory, select, type MemoryPacket } from "./memory.ts";

/** What each part of a bounded `card` request may cost, in estimated tokens. The total includes the image. */
export const DRIVER_BUDGET = { total: 3000, image: 450, persistent: 600, plan: 300, activity: 300, recent: 300, events: 150, memory: 600 } as const;
export const RECENT_OUTCOMES = 5;

/**
 * How a driver request is assembled. `card` is the bounded packet: the present moment and a few outcomes. `thread` is a long, rich
 * text history in time order, older stretches folded into short accounts, and the last few pictures. Short context
 * makes short-sighted choices, so the limits of `thread` are generous. Every limit is a plain number a run can change.
 */
export type ContextConfig = {
	mode: "card" | "thread";
	/** The ceiling of the whole request, pictures included. */
	maxTokens: number;
	/** Pictures that go back into the request, the current one included. */
	images: number;
	historyTokens: number;
	memoryTokens: number;
	recentOutcomes: number;
	/** The estimated cost of one picture. The request log has the real count. */
	imageTokens: number;
};
export const CARD_CONTEXT: ContextConfig = { mode: "card", maxTokens: DRIVER_BUDGET.total, images: 1, historyTokens: 0, memoryTokens: DRIVER_BUDGET.memory, recentOutcomes: RECENT_OUTCOMES, imageTokens: DRIVER_BUDGET.image };
export const THREAD_CONTEXT: ContextConfig = { mode: "thread", maxTokens: 60_000, images: 4, historyTokens: 40_000, memoryTokens: 6000, recentOutcomes: RECENT_OUTCOMES, imageTokens: DRIVER_BUDGET.image };

export type ContextStrategy = { readonly config: ContextConfig };
export const cardStrategy = (config: Partial<ContextConfig> = {}): ContextStrategy => ({ config: { ...CARD_CONTEXT, ...config, mode: "card" } });
export const threadStrategy = (config: Partial<ContextConfig> = {}): ContextStrategy => ({ config: { ...THREAD_CONTEXT, ...config, mode: "thread" } });

export type ObservationView = { id: ObservationMeta["id"]; ageMs: number; screen: Screen; image: ImageRef };

export type DriverPacket = {
	kind: "driver";
	strategy: ContextConfig["mode"];
	basis: DecisionBasis;
	profile: PlayerProfile;
	mode: Mode;
	observation: ObservationView;
	/** Pictures for the request, oldest first. The last is the current frame. */
	images: readonly ImageRef[];
	imageAgesMs: readonly number[];
	input: { running: string | null; remainingMs: number | null };
	/** What the fast controller is told to do now, or null when it has no intent. */
	intent: string | null;
	/** The planner's plan and its newest directives, when there are any. */
	plan: { revision: number; goals: readonly string[]; priorities: readonly string[]; avoid: readonly string[]; directives: readonly string[] } | null;
	activity: { id: ActivityId; purpose: string; state: ActivityState["kind"]; intention: string | null; visibleSuccess: string | null; returnTo: ActivityId | null } | null;
	suspended: readonly { id: ActivityId; purpose: string; why: string; resumeWhen: string }[];
	commitments: readonly { id: Commitment["id"]; kind: Commitment["kind"]; text: string }[];
	inbox: readonly { id: MessageId; text: string }[];
	/** What the player says it is doing and why, in its own words. */
	account: string | null;
	/** Older stretches, folded. Oldest first. */
	periods: readonly string[];
	/** Recent history in full, oldest first, each line stamped with its time. */
	history: readonly string[];
	recent: readonly string[];
	events: readonly string[];
	memories: readonly { id: MemoryId; kind: MemoryEntry["kind"]; text: string }[];
	uncertain: readonly string[];
	wakes: readonly WakeReason[];
	capabilities: readonly MotorCapability[];
	note: string | null;
	accounting: { tokens: number; ceiling: number; chars: number; omitted: Record<string, number> };
};

/** The one fixed shape of a fast call: the newest frame, a short intent, what is held now and the last two outcomes. No archive. */
export type ControlPacket = {
	kind: "fast";
	basis: DecisionBasis;
	observation: ObservationView;
	intent: { instruction: string; allowed: readonly MotorCapability[] };
	input: { running: string | null; remainingMs: number | null };
	outcomes: readonly string[];
};

const ageOf = (observation: ObservationMeta, now: Instant): number => Math.max(0, Math.round(elapsed(observation.receivedAt, now) + observation.captureAgeUpperMs));

const runningInput = (state: PlayerSession, now: Instant): DriverPacket["input"] => {
	const action = state.control.action;
	if (action === null || action.kind === "terminal" || action.kind === "proposed") return { running: null, remainingMs: null };
	const { intent } = action.action.proposal;
	const label = intent.kind === "move" ? `${intent.direction}` : intent.kind;
	return { running: label, remainingMs: Math.max(0, Math.round(elapsed(now, action.action.validUntil))) };
};

/** The inputs of one basis. Both packet kinds share it. */
export function basisOf(state: PlayerSession, observation: ObservationMeta, path: DecisionBasis["path"]): DecisionBasis {
	return {
		observation: observation.id,
		activityRevision: state.activityRevision,
		safetyRevision: state.safetyRevision,
		inputCursor: state.cursor,
		memoryRevision: state.memory.revision,
		fence: state.control.fence as ControlFence,
		path,
	};
}

/** What to look up in memory for this state: the current purpose and intention, and anything the driver asked to recall. */
export function memoryQueryOf(state: PlayerSession, budgetTokens: number = DRIVER_BUDGET.memory) {
	const activity = state.current === null ? undefined : state.activities[state.current];
	const intention = activity?.state.kind === "active" ? activity.state.intention : "";
	return { activity: state.current, text: `${activity?.purpose ?? ""} ${intention} ${state.account ?? ""} ${state.inbox.map((m) => m.text).join(" ")}`, recalled: state.recalled, budgetTokens };
}

export const selectMemory = (state: PlayerSession, strategy: ContextStrategy = cardStrategy()): MemoryPacket => select(state.memory, memoryQueryOf(state, strategy.config.memoryTokens));

const clipList = <T>(items: readonly T[], budget: number, cost: (item: T) => number): { kept: T[]; omitted: number; tokens: number } => {
	const kept: T[] = [];
	let tokens = 0;
	for (const item of items) {
		const c = cost(item) + 2;
		if (tokens + c > budget) continue;
		kept.push(item);
		tokens += c;
	}
	return { kept, omitted: items.length - kept.length, tokens };
};

const stamp = (line: HistoryLine): string => `b${line.boot} ${Math.floor(line.at / 60_000)}:${String(Math.floor((line.at % 60_000) / 1000)).padStart(2, "0")}`;
const renderHistory = (line: HistoryLine): string => `${stamp(line)} [${line.kind}] ${line.text}`;

/**
 * The newest history that fits, in time order. Lines are stamped with the session clock, not with an age, so a line reads the same in the
 * next request and the start of the request stays the same until the history is folded: that keeps a long request cacheable.
 */
function historyWithin(history: readonly HistoryLine[], budget: number): { lines: string[]; omitted: number; tokens: number } {
	const out: string[] = [];
	let tokens = 0;
	for (let i = history.length - 1; i >= 0; i--) {
		const line = renderHistory(history[i]!);
		const cost = estimateTokens(line) + 2;
		if (tokens + cost > budget) return { lines: out.reverse(), omitted: i + 1, tokens };
		out.push(line);
		tokens += cost;
	}
	return { lines: out.reverse(), omitted: 0, tokens };
}

/**
 * The request of one driver call, from the state, the newest frame and the selected memories. It is a pure function: the journal's
 * `decision-started` event holds the hash of this packet, so a replay of the journal up to that event rebuilds it.
 */
export function buildPacket({ state, observation, memory, now, strategy = cardStrategy() }: { state: PlayerSession; observation: ObservationMeta; memory: MemoryPacket; now: Instant; strategy?: ContextStrategy }): DriverPacket {
	const cfg = strategy.config;
	const activity = state.current === null ? null : (state.activities[state.current] ?? null);
	const omitted: Record<string, number> = {};
	let tokens = 0;

	const persistentCost = (c: { text: string }) => estimateTokens(c.text);
	const commitments = clipList(state.commitments.map((c) => ({ id: c.id, kind: c.kind, text: c.text as string })), DRIVER_BUDGET.persistent, persistentCost);
	const inbox = clipList(state.inbox.map((m) => ({ id: m.id, text: m.text as string })), DRIVER_BUDGET.persistent - commitments.tokens, persistentCost);
	tokens += commitments.tokens + inbox.tokens;
	if (commitments.omitted > 0) omitted.commitments = commitments.omitted;
	if (inbox.omitted > 0) omitted.inbox = inbox.omitted;

	const planLines = (items: readonly string[]) => clipList(items, DRIVER_BUDGET.plan, (t) => estimateTokens(t));
	const plan: DriverPacket["plan"] =
		state.plan === null && state.directives.length === 0
			? null
			: {
					revision: state.plan?.revision ?? 0,
					goals: planLines(state.plan?.goals ?? []).kept,
					priorities: planLines(state.plan?.priorities ?? []).kept,
					avoid: planLines(state.plan?.avoid ?? []).kept,
					directives: planLines(state.directives.slice(-3).map((d) => d.text as string)).kept,
				};
	if (plan !== null) tokens += Math.min(DRIVER_BUDGET.plan, estimateTokens(JSON.stringify(plan)));

	const goal = activity === null ? undefined : state.goals[activity.goals.at(-1)!];
	const activityView: DriverPacket["activity"] =
		activity === null
			? null
			: {
					id: activity.id,
					purpose: activity.purpose,
					state: activity.state.kind,
					returnTo: activity.returnTo,
					intention: activity.state.kind === "active" || activity.state.kind === "candidate-complete" ? (goal?.objective ?? null) : null,
					visibleSuccess: goal?.visibleSuccess ?? null,
				};
	if (activityView !== null) tokens += estimateTokens(`${activityView.purpose} ${activityView.intention ?? ""} ${activityView.visibleSuccess ?? ""}`) + 12;

	const suspended = clipList(
		Object.values(state.activities)
			.filter((a) => a.state.kind === "suspended" && a.id !== state.current)
			.map((a) => ({ id: a.id, purpose: a.purpose as string, why: a.state.kind === "suspended" ? a.state.why : "", resumeWhen: a.state.kind === "suspended" ? a.state.resumeWhen : "" })),
		DRIVER_BUDGET.activity * (cfg.mode === "thread" ? 4 : 1),
		(s) => estimateTokens(`${s.purpose} ${s.why} ${s.resumeWhen}`) + 8,
	);
	tokens += suspended.tokens;
	if (suspended.omitted > 0) omitted.suspended = suspended.omitted;

	const recent = state.recent.slice(-cfg.recentOutcomes);
	tokens += recent.reduce((n, line) => n + estimateTokens(line) + 2, 0);
	const events = clipList([...state.notes].reverse(), DRIVER_BUDGET.events, (n) => estimateTokens(n)).kept.reverse();
	tokens += events.reduce((n, line) => n + estimateTokens(line) + 2, 0);

	const account = state.account === null ? null : (state.account as string);
	if (account !== null) tokens += estimateTokens(account);

	let periods: string[] = [];
	let history: string[] = [];
	if (cfg.mode === "thread") {
		periods = state.periods.map((p) => p.text as string);
		const periodTokens = periods.reduce((n, p) => n + estimateTokens(p) + 2, 0);
		const within = historyWithin(state.history, Math.max(0, cfg.historyTokens - periodTokens));
		history = within.lines;
		tokens += periodTokens + within.tokens;
		if (within.omitted > 0) omitted.history = within.omitted;
	}

	const imagesWanted = Math.max(1, cfg.images);
	const trail = state.trail.filter((f) => f.boot === state.bootCount && f.image.sha256 !== observation.image.sha256).slice(-(imagesWanted - 1));
	const images = [...(imagesWanted > 1 ? trail.map((f) => f.image) : []), observation.image];
	const imageAgesMs = [...(imagesWanted > 1 ? trail.map((f) => Math.max(0, Math.round(elapsed(f.at, now)))) : []), ageOf(observation, now)];
	tokens += images.length * cfg.imageTokens + 150;

	const room = Math.max(0, Math.min(cfg.memoryTokens, cfg.maxTokens - tokens));
	const memories = clipList(memory.entries, room, (e) => estimateTokens(renderMemory(e)) + 4);
	tokens += memories.tokens;
	if (memory.omitted + memories.omitted > 0) omitted.memories = memory.omitted + memories.omitted;

	const uncertain = state.belongings.kind === "uncertain" ? [`belongings: ${state.belongings.why}`] : [];
	tokens += uncertain.length * 15;

	const packet: DriverPacket = {
		kind: "driver",
		strategy: cfg.mode,
		basis: basisOf(state, observation, "driver"),
		profile: state.profile,
		mode: state.mode,
		observation: { id: observation.id, ageMs: ageOf(observation, now), screen: state.screen, image: observation.image },
		images,
		imageAgesMs,
		input: runningInput(state, now),
		intent: state.control.intent === null ? null : (state.control.intent.instruction as string),
		plan,
		activity: activityView,
		suspended: suspended.kept,
		commitments: commitments.kept,
		inbox: inbox.kept,
		account,
		periods,
		history,
		recent,
		events,
		memories: memories.kept.map((e) => ({ id: e.id, kind: e.kind, text: renderMemory(e) })),
		uncertain,
		wakes: [...new Set(state.wakes.map((w) => w.reason))],
		capabilities: state.capabilities,
		note: state.failures.parse > 0 ? "Your last reply was not a valid JSON object of the contract. Reply with exactly one JSON object." : null,
		accounting: { tokens, ceiling: cfg.maxTokens, chars: 0, omitted },
	};
	packet.accounting.chars = renderDriverText(packet).length;
	return packet;
}

/** What the harness knew about a request when it sent it. The adapter logs the real size beside this. */
export const sizeOf = (packet: DriverPacket): RequestSize => ({
	strategy: packet.strategy,
	tokens: packet.accounting.tokens,
	chars: packet.accounting.chars,
	images: packet.images.length,
	historyLines: packet.history.length,
	omitted: packet.accounting.omitted,
});

export function buildControlPacket({ state, observation, now }: { state: PlayerSession; observation: ObservationMeta; now: Instant }): ControlPacket | null {
	const intent = state.control.intent;
	if (intent === null) return null;
	return {
		kind: "fast",
		basis: basisOf(state, observation, "fast"),
		observation: { id: observation.id, ageMs: ageOf(observation, now), screen: state.screen, image: observation.image },
		intent: { instruction: intent.instruction, allowed: intent.allowed },
		input: runningInput(state, now),
		outcomes: state.recent.slice(-2),
	};
}

export const packetSha = (packet: DriverPacket | ControlPacket): string => digestOf(packet);

/**
 * The text of a driver request. The pictures go first. The steady parts come first in the text, the moving parts last, so that
 * a long request keeps the same beginning from one call to the next.
 */
export function renderDriverText(packet: DriverPacket): string {
	const lines: string[] = [];
	lines.push(`You are ${packet.profile.name}. ${packet.profile.about}`);
	if (packet.plan !== null) {
		const { plan } = packet;
		lines.push(`Plan (revision ${plan.revision}):`);
		if (plan.goals.length > 0) lines.push(`- goals: ${plan.goals.join("; ")}`);
		if (plan.priorities.length > 0) lines.push(`- priorities: ${plan.priorities.join("; ")}`);
		if (plan.avoid.length > 0) lines.push(`- avoid: ${plan.avoid.join("; ")}`);
		for (const d of plan.directives) lines.push(`- directive: ${d}`);
	}
	if (packet.commitments.length > 0) lines.push("Open requests and promises:", ...packet.commitments.map((c) => `- ${c.id} [${c.kind}] ${c.text}`));
	if (packet.periods.length > 0) lines.push("Earlier, in short:", ...packet.periods.map((p) => `- ${p}`));
	if (packet.history.length > 0) lines.push("What has happened, oldest first (b is the session run, then minutes:seconds):", ...packet.history);
	if (packet.account !== null) lines.push(`Your own account of what you are doing and why: ${packet.account}`);
	if (packet.activity === null) lines.push("Current activity: none. Choose what to do with an intend reply, or just look around.");
	else {
		const a = packet.activity;
		lines.push(`Current activity ${a.id} (${a.state}): ${a.purpose}.${a.intention === null || a.intention === a.purpose ? "" : ` Next: ${a.intention}.`}${a.visibleSuccess === null ? "" : ` Done would look like: ${a.visibleSuccess}.`}${a.returnTo === null ? "" : ` Came from ${a.returnTo}.`}`);
	}
	for (const s of packet.suspended) lines.push(`Suspended ${s.id}: ${s.purpose} (${s.why}; resume when ${s.resumeWhen}).`);
	if (packet.memories.length > 0) lines.push("Memories:", ...packet.memories.map((m) => `- ${m.id} (${m.kind}) ${m.text}`));
	if (packet.uncertain.length > 0) lines.push(...packet.uncertain.map((u) => `Uncertain: ${u}.`));
	if (packet.recent.length > 0) lines.push("Last outcomes:", ...packet.recent.map((r, i) => `${i + 1}. ${r}`));
	if (packet.events.length > 0) lines.push("Since your last look:", ...packet.events.map((e) => `- ${e}`));
	if (packet.inbox.length > 0) lines.push("Unanswered messages:", ...packet.inbox.map((m) => `- ${m.id}: ${m.text}`));
	lines.push(`Mode: ${packet.mode}. Screen: ${packet.observation.screen}. ${packet.images.length > 1 ? `${packet.images.length} pictures are attached, oldest first, taken ${packet.imageAgesMs.slice(0, -1).map((ms) => `${Math.round(ms / 1000)} s`).join(", ")} ago and then ${packet.observation.ageMs} ms ago (the last is now).` : `The picture is ${packet.observation.ageMs} ms old.`}`);
	lines.push(packet.input.running === null ? "Input now: none." : `Input now: ${packet.input.running}, ${packet.input.remainingMs} ms left.`);
	lines.push(packet.intent === null ? "The fast controller has no intent." : `The fast controller is following your intent: ${packet.intent}`);
	lines.push(`Why you were woken: ${packet.wakes.length === 0 ? "nothing special" : packet.wakes.join(", ")}.`);
	lines.push(`You can: ${packet.capabilities.join(", ")}.`);
	if (packet.note !== null) lines.push(packet.note);
	return lines.join("\n");
}

/** Keys and values an evaluator owns. None may appear in a packet. The tests plant canaries and check with this. */
export const EVALUATOR_KEYS = ["family", "seed", "layout", "scene", "scene_digest", "telemetry", "rcon", "coords", "coordinates", "run_context", "suite", "arm", "label", "x", "y", "z", "world"] as const;

/** The paths of any forbidden key in a value, or any of the given strings in its text. Empty when the value is clean. */
export function findEvaluatorLeaks(value: unknown, canaries: readonly string[] = []): string[] {
	const found: string[] = [];
	const walk = (v: unknown, path: string): void => {
		if (Array.isArray(v)) v.forEach((item, i) => walk(item, `${path}[${i}]`));
		else if (v !== null && typeof v === "object") {
			for (const [k, item] of Object.entries(v)) {
				if ((EVALUATOR_KEYS as readonly string[]).includes(k)) found.push(`${path}.${k}`);
				walk(item, `${path}.${k}`);
			}
		} else if (typeof v === "string") for (const c of canaries) if (v.includes(c)) found.push(`${path}=${c}`);
	};
	walk(value, "$");
	return found;
}
