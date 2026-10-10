import type { DecisionBody, ActivityChange, ActivityDraft, ActionProposal, CommitmentDraft, DecisionReply, Direction, EvidenceRef, MemoryEntryDraft, MemoryPatch, MotorIntent, Rect01, StopCondition, TapKey, VisualAnchor, VisualIntentDraft, MotorCapability, Evidence, Invalidation } from "./domain.ts";
import { HOTBAR_KEYS, INTERACT_MS, LOOK_OVER_MS, MOVE_MS } from "./domain.ts";
import { digestOf } from "./digest.ts";
import type { ActivityId, CommitmentId, Revision, DurationMs, MemoryId, MessageId, ObservationId, VisualAnchorId } from "./ids.ts";
import { DURATION, fail, ok, parseDuration, parseId, parseNumberOneOf, parseOneOf, parseText, TEXT, type Parsed } from "./ids.ts";
import type { DriverPacket } from "./packet.ts";
import type { Degrees } from "./domain.ts";

/** The ids a reply may name. They are the ones in the packet the model read. */
export type ReplyScope = {
	observation: ObservationId;
	messages: ReadonlySet<MessageId>;
	activities: ReadonlySet<ActivityId>;
	commitments: ReadonlySet<CommitmentId>;
	memories: ReadonlySet<MemoryId>;
	capabilities: readonly MotorCapability[];
	/** The revision of the plan the model read, or null when there was none. */
	plan: number | null;
};

export const scopeOf = (packet: DriverPacket): ReplyScope => ({
	observation: packet.observation.id,
	messages: new Set(packet.inbox.map((m) => m.id)),
	activities: new Set([...(packet.activity === null ? [] : [packet.activity.id]), ...packet.suspended.map((s) => s.id)]),
	commitments: new Set(packet.commitments.map((c) => c.id)),
	memories: new Set(packet.memories.map((m) => m.id)),
	capabilities: packet.capabilities,
	plan: packet.plan?.revision ?? null,
});

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const FENCE = "```";
const unfence = (raw: string): string => {
	let t = raw.trim();
	if (t.startsWith(`${FENCE}json`)) t = t.slice(FENCE.length + 4);
	else if (t.startsWith(FENCE)) t = t.slice(FENCE.length);
	if (t.endsWith(FENCE)) t = t.slice(0, -FENCE.length);
	return t.trim();
};

const needText = (o: Obj, key: string, max: number): Parsed<ReturnType<typeof parseText> & string> => {
	const value = parseText(o[key], max);
	return value === null ? fail(`${key} must be non-empty text`) : ok(value);
};
const seconds = (raw: unknown, fallback: number, bounds: { min: number; max: number }): Parsed<DurationMs> => {
	if (raw === undefined || raw === null) return ok(fallback as DurationMs);
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fail("seconds must be a number");
	const ms = parseDuration(Math.round(raw * 1000), bounds);
	return ms === null ? fail(`seconds must be ${bounds.min / 1000} to ${bounds.max / 1000}`) : ok(ms);
};

const REGION = (raw: unknown): Rect01 | null => {
	if (!isObj(raw)) return null;
	const { x, y, w, h } = raw;
	if (![x, y, w, h].every((n) => typeof n === "number" && n >= 0 && n <= 1)) return null;
	return { x: x as number, y: y as number, w: w as number, h: h as number };
};

/** An anchor's id comes from its frame and region, so the same choice makes the same id after a restart. */
export const anchorOf = (observation: ObservationId, region: Rect01): VisualAnchor => ({ id: `anchor-${digestOf({ observation, region }).slice(0, 10)}` as VisualAnchorId, observation, region });

function parseEvidence(raw: unknown, scope: ReplyScope): Parsed<EvidenceRef[]> {
	if (raw === undefined || raw === null) return ok([]);
	if (!Array.isArray(raw)) return fail("evidence must be a list");
	const out: EvidenceRef[] = [];
	for (const item of raw) {
		if (item === "now") out.push({ kind: "pixels", observation: scope.observation, region: "full" });
		else if (typeof item === "string" && item.startsWith("msg:")) {
			const id = parseId<"Message">(item.slice(4));
			if (id === null || !scope.messages.has(id)) return fail(`unknown evidence ${item}`);
			out.push({ kind: "user", message: id });
		} else return fail("evidence is now or msg:<id>");
	}
	return ok(out);
}

const nowEvidence = (scope: ReplyScope): Evidence => [{ kind: "pixels", observation: scope.observation, region: "full" }];

const INVALIDATIONS = ["death", "relocation", "disconnect", "restart"] as const satisfies readonly Invalidation[];
const MEMORY_KINDS = ["experience", "landmark", "belief", "routine"] as const;

function parseMemory(raw: unknown, scope: ReplyScope): Parsed<MemoryPatch | null> {
	if (raw === undefined || raw === null) return ok(null);
	if (!isObj(raw)) return fail("memory must be an object or null");
	const add: MemoryEntryDraft[] = [];
	for (const item of Array.isArray(raw.add) ? raw.add : []) {
		if (!isObj(item)) return fail("memory.add items are objects");
		const kind = parseOneOf(item.kind, MEMORY_KINDS);
		const body = parseText(item.text, TEXT.memory);
		if (kind === null || body === null) return fail("memory.add needs kind and text");
		const evidence = parseEvidence(item.evidence, scope);
		if (!evidence.ok) return evidence;
		const invalidatedBy = (Array.isArray(item.invalidated_by) ? item.invalidated_by : []).map((v) => parseOneOf(v, INVALIDATIONS));
		if (invalidatedBy.some((v) => v === null)) return fail("memory.add invalidated_by is death, relocation, disconnect or restart");
		const [first, ...rest] = evidence.value;
		add.push({ kind, text: body, evidence: first === undefined ? nowEvidence(scope) : [first, ...rest], activity: null, invalidatedBy: invalidatedBy as Invalidation[] });
	}
	const supersede: MemoryPatch["supersede"][number][] = [];
	for (const item of Array.isArray(raw.supersede) ? raw.supersede : []) {
		if (!isObj(item)) return fail("memory.supersede items are objects");
		const id = parseId<"Memory">(item.id);
		const reason = parseText(item.reason, TEXT.reason);
		if (id === null || !scope.memories.has(id) || reason === null) return fail("memory.supersede needs a memory id from the packet and a reason");
		supersede.push({ id, reason });
	}
	return add.length === 0 && supersede.length === 0 ? ok(null) : ok({ add, supersede });
}

const STOPS = ["screen-changed", "hud-alert", "no-visible-progress"] as const;
function parseStops(raw: unknown): Parsed<StopCondition[]> {
	if (raw === undefined || raw === null) return ok([]);
	if (!Array.isArray(raw)) return fail("stop_when must be a list");
	const out: StopCondition[] = [];
	for (const item of raw) {
		const kind = parseOneOf(item, STOPS);
		if (kind === null) return fail("stop_when is screen-changed, hud-alert or no-visible-progress");
		out.push(kind === "no-visible-progress" ? { kind, windowMs: 3000 as DurationMs } : { kind });
	}
	return ok(out);
}

const DIRECTIONS = ["forward", "back", "left", "right"] as const satisfies readonly Direction[];
const TAP_KEYS = ["inventory", ...HOTBAR_KEYS, "close_screen", "respawn"] as const satisfies readonly TapKey[];

function parseIntent(raw: unknown, scope: ReplyScope): Parsed<MotorIntent> {
	if (!isObj(raw)) return fail("intent must be an object");
	switch (raw.kind) {
		case "move": {
			const direction = parseOneOf(raw.direction, DIRECTIONS);
			const duration = parseNumberOneOf(raw.duration_ms, MOVE_MS);
			const gait = raw.gait === undefined ? "walk" : parseOneOf(raw.gait, ["walk", "sneak"] as const);
			if (direction === null || duration === null || gait === null) return fail("move needs direction, duration_ms of 250, 500 or 1000, and gait walk or sneak");
			return ok({ kind: "move", direction, gait, jump: raw.jump === true, duration });
		}
		case "look": {
			const yaw = raw.yaw_deg;
			const pitch = raw.pitch_deg ?? 0;
			const over = raw.over_ms === undefined ? 0 : parseNumberOneOf(raw.over_ms, LOOK_OVER_MS);
			if (typeof yaw !== "number" || !Number.isInteger(yaw) || yaw < -90 || yaw > 90) return fail("look yaw_deg is an integer from -90 to 90");
			if (typeof pitch !== "number" || !Number.isInteger(pitch) || pitch < -45 || pitch > 45) return fail("look pitch_deg is an integer from -45 to 45");
			if (over === null) return fail("look over_ms is 0, 200 or 400");
			return ok({ kind: "look", yaw: yaw as Degrees, pitch: pitch as Degrees, overMs: over });
		}
		case "tap": {
			const key = parseOneOf(raw.key, TAP_KEYS);
			return key === null ? fail("tap key is inventory, hotbar-1 to hotbar-9, close_screen or respawn") : ok({ kind: "tap", key });
		}
		case "hold-interaction": {
			const button = parseOneOf(raw.button, ["attack", "use"] as const);
			const duration = parseNumberOneOf(raw.duration_ms, INTERACT_MS);
			const region = REGION(raw.region);
			if (button === null || duration === null || region === null) return fail("hold-interaction needs button, duration_ms and a region of the picture");
			return ok({ kind: "hold-interaction", button, duration, anchor: anchorOf(scope.observation, region).id });
		}
		case "ui-click": {
			const at = isObj(raw.at) && typeof raw.at.x === "number" && typeof raw.at.y === "number" && raw.at.x >= 0 && raw.at.x <= 1 && raw.at.y >= 0 && raw.at.y <= 1 ? { x: raw.at.x, y: raw.at.y } : null;
			const button = raw.button === undefined ? "left" : parseOneOf(raw.button, ["left", "right"] as const);
			const modifier = raw.modifier === undefined ? "none" : parseOneOf(raw.modifier, ["none", "shift"] as const);
			if (at === null || button === null || modifier === null) return fail("ui-click needs at {x,y} in 0..1, and optional button and modifier");
			return ok({ kind: "ui-click", at, button, modifier, screenEvidence: scope.observation });
		}
		case "stop":
			return ok({ kind: "stop" });
		default:
			return fail("intent kind is move, look, tap, hold-interaction, ui-click or stop");
	}
}

function parseActivityDraft(raw: unknown, scope: ReplyScope): Parsed<ActivityDraft> {
	if (!isObj(raw)) return fail("activity must be an object");
	const purpose = needText(raw, "purpose", TEXT.purpose);
	if (!purpose.ok) return purpose;
	const intention = raw.intention === undefined || raw.intention === null ? ok(purpose.value) : needText(raw, "intention", TEXT.note);
	if (!intention.ok) return intention;
	const success = raw.visible_success === undefined || raw.visible_success === null ? ok(parseText("it feels done", TEXT.note)!) : needText(raw, "visible_success", TEXT.note);
	if (!success.ok) return success;
	const review = seconds(raw.review_after_s, 30_000, DURATION.review);
	if (!review.ok) return review;
	let origin: ActivityDraft["origin"] = { kind: "self" };
	if (raw.request_message !== undefined && raw.request_message !== null) {
		const id = parseId<"Message">(raw.request_message);
		if (id === null || !scope.messages.has(id)) return fail("request_message must be an unanswered message id");
		origin = { kind: "request", message: id };
	} else if (raw.from_plan === true) {
		if (scope.plan === null) return fail("from_plan needs a plan in the packet");
		origin = { kind: "planner", plan: scope.plan as Revision };
	}
	let interrupt: ActivityDraft["interrupt"] = null;
	if (isObj(raw.interrupt)) {
		const why = parseText(raw.interrupt.why, TEXT.reason);
		if (why === null) return fail("interrupt needs why");
		if (raw.interrupt.how === "suspend") {
			const resumeWhen = parseText(raw.interrupt.resume_when, TEXT.reason);
			if (resumeWhen === null) return fail("a suspend interrupt needs resume_when");
			interrupt = { how: "suspend", why, resumeWhen };
		} else if (raw.interrupt.how === "abandon") interrupt = { how: "abandon", why };
		else return fail("interrupt how is suspend or abandon");
	}
	return ok({ purpose: purpose.value, intention: intention.value, visibleSuccess: success.value, origin, interrupt, reviewAfterMs: review.value });
}

function parseIntentDraft(raw: unknown, scope: ReplyScope): Parsed<VisualIntentDraft | null> {
	if (raw === undefined || raw === null) return ok(null);
	if (!isObj(raw)) return fail("intent must be an object or null");
	const instruction = needText(raw, "instruction", TEXT.note);
	if (!instruction.ok) return instruction;
	const review = seconds(raw.review_after_s, 10_000, DURATION.review);
	if (!review.ok) return review;
	const allowed = (Array.isArray(raw.allowed) ? raw.allowed : ["move", "look"]).map((v) => parseOneOf(v, ["move", "look", "interact", "ui"] as const));
	if (allowed.length === 0 || allowed.some((v) => v === null)) return fail("allowed is a list of move, look, interact, ui");
	const stops = parseStops(raw.stop_when);
	if (!stops.ok) return stops;
	let anchor: VisualAnchor | null = null;
	if (raw.region !== undefined && raw.region !== null) {
		const region = REGION(raw.region);
		if (region === null) return fail("region is {x,y,w,h} in 0..1");
		anchor = anchorOf(scope.observation, region);
	}
	return ok({ instruction: instruction.value, anchor, allowed: allowed as MotorCapability[], reviewAfterMs: review.value, stopWhen: stops.value });
}

const COMMITMENT_KINDS = ["standing", "deferred", "follow"] as const;
function parseCommitment(raw: unknown): Parsed<CommitmentDraft | null> {
	if (raw === undefined || raw === null) return ok(null);
	if (!isObj(raw)) return fail("commitment must be an object or null");
	const kind = parseOneOf(raw.kind, COMMITMENT_KINDS);
	const body = parseText(raw.text, TEXT.note);
	return kind === null || body === null ? fail("commitment needs kind (standing, deferred, follow) and text") : ok({ kind, text: body });
}

function parseChange(raw: unknown, scope: ReplyScope): Parsed<ActivityChange> {
	if (!isObj(raw)) return fail("change must be an object");
	switch (raw.kind) {
		case "progress": {
			const note = needText(raw, "note", TEXT.note);
			return note.ok ? ok({ kind: "progress", note: note.value }) : note;
		}
		case "candidate-complete":
		case "complete": {
			const result = needText(raw, "result", TEXT.note);
			return result.ok ? ok({ kind: raw.kind, result: result.value }) : result;
		}
		case "suspend": {
			const why = needText(raw, "why", TEXT.reason);
			const resume = needText(raw, "resume_when", TEXT.reason);
			return why.ok && resume.ok ? ok({ kind: "suspend", why: why.value, resumeWhen: resume.value }) : fail("suspend needs why and resume_when");
		}
		case "resume": {
			const intent = parseIntentDraft(raw.intent, scope);
			return intent.ok ? ok({ kind: "resume", intent: intent.value }) : intent;
		}
		case "abandon": {
			const why = needText(raw, "why", TEXT.reason);
			return why.ok ? ok({ kind: "abandon", why: why.value }) : why;
		}
		case "revise": {
			const intention = needText(raw, "intention", TEXT.note);
			const success = needText(raw, "visible_success", TEXT.note);
			const review = seconds(raw.review_after_s, 30_000, DURATION.review);
			const intent = parseIntentDraft(raw.intent, scope);
			if (!intention.ok || !success.ok || !review.ok) return fail("revise needs intention, visible_success and review_after_s");
			if (!intent.ok) return intent;
			return ok({ kind: "revise", intention: intention.value, visibleSuccess: success.value, reviewAfterMs: review.value, intent: intent.value });
		}
		default:
			return fail("change kind is progress, candidate-complete, complete, suspend, resume, abandon or revise");
	}
}

function parseAction(raw: Obj, scope: ReplyScope): Parsed<ActionProposal> {
	const intent = parseIntent(raw.intent, scope);
	if (!intent.ok) return intent;
	const reason = parseText(raw.reason, TEXT.reason) ?? parseText("no reason given", TEXT.reason)!;
	const stops = parseStops(raw.stop_when);
	if (!stops.ok) return stops;
	return ok({ intent: intent.value, stopWhen: stops.value, reason });
}

/** Parses the text of a driver reply at the boundary. Any fault comes back as an error text: the caller turns it into a stop and a log line. */
export function parseDecisionReply(textReply: string, scope: ReplyScope): Parsed<DecisionReply> {
	let raw: unknown;
	try {
		raw = JSON.parse(unfence(textReply));
	} catch {
		return fail("not JSON");
	}
	if (!isObj(raw)) return fail("the reply must be one JSON object");
	const body = parseBody(raw, scope);
	if (!body.ok) return body;
	if (raw.account === undefined || raw.account === null) return body;
	const account = parseText(raw.account, MAX_ACCOUNT);
	return account === null ? fail("account must be text") : ok({ ...body.value, account });
}

const MAX_ACCOUNT = 1200;

function parseBody(raw: Obj, scope: ReplyScope): Parsed<DecisionBody> {
	switch (raw.kind) {
		case "act": {
			const action = parseAction(raw, scope);
			const memory = parseMemory(raw.memory, scope);
			if (!action.ok) return action;
			if (!memory.ok) return memory;
			return ok({ kind: "act", action: action.value, memory: memory.value });
		}
		case "intend": {
			const activity = parseActivityDraft(raw.activity, scope);
			const intent = parseIntentDraft(raw.intent, scope);
			const commitment = parseCommitment(raw.commitment);
			const memory = parseMemory(raw.memory, scope);
			if (!activity.ok) return activity;
			if (!intent.ok) return intent;
			if (!commitment.ok) return commitment;
			if (!memory.ok) return memory;
			return ok({ kind: "intend", activity: activity.value, intent: intent.value, commitment: commitment.value, memory: memory.value });
		}
		case "activity-update": {
			const activity = parseId<"Activity">(raw.activity);
			if (activity === null || !scope.activities.has(activity)) return fail("activity must be an activity id from the packet");
			const change = parseChange(raw.change, scope);
			const evidence = parseEvidence(raw.evidence, scope);
			if (!change.ok) return change;
			if (!evidence.ok) return evidence;
			return ok({ kind: "activity-update", activity, change: change.value, evidence: evidence.value });
		}
		case "recall": {
			const query = needText(raw, "query", TEXT.reason);
			return query.ok ? ok({ kind: "recall", query: query.value }) : query;
		}
		case "consult": {
			const question = needText(raw, "question", TEXT.note);
			const evidence = parseEvidence(raw.evidence, scope);
			if (!question.ok) return question;
			if (!evidence.ok) return evidence;
			return ok({ kind: "consult", question: question.value, evidence: evidence.value });
		}
		case "say": {
			const body = needText(raw, "text", TEXT.message);
			const commitment = parseCommitment(raw.commitment);
			if (!body.ok) return body;
			if (!commitment.ok) return commitment;
			let replyTo: MessageId | null = null;
			if (raw.reply_to !== undefined && raw.reply_to !== null) {
				replyTo = parseId<"Message">(raw.reply_to);
				if (replyTo === null || !scope.messages.has(replyTo)) return fail("reply_to must be an unanswered message id");
			}
			const discharge = (Array.isArray(raw.discharge) ? raw.discharge : []).map((v) => parseId<"Commitment">(v));
			if (discharge.some((id) => id === null || !scope.commitments.has(id))) return fail("discharge lists commitment ids from the packet");
			return ok({ kind: "say", replyTo, text: body.value, commitment: commitment.value, discharge: discharge as CommitmentId[] });
		}
		case "wait": {
			const reason = needText(raw, "reason", TEXT.reason);
			const review = seconds(raw.review_after_s, 10_000, DURATION.wait);
			if (!reason.ok) return reason;
			if (!review.ok) return review;
			return ok({ kind: "wait", reason: reason.value, reviewAfterMs: review.value });
		}
		case "reflect": {
			const memory = parseMemory(raw.memory, scope);
			if (!memory.ok) return memory;
			return memory.value === null ? fail("reflect needs a memory patch") : ok({ kind: "reflect", memory: memory.value });
		}
		default:
			return fail("kind is act, intend, activity-update, recall, consult, say, wait or reflect");
	}
}
