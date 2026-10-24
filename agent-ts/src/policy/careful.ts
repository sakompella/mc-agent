import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result } from "better-result";
import { Value } from "typebox/value";
import { type ClaudeEndpoint, type ModelSpec, SONNET_MEDIUM, thinkingFields } from "../../../sandbox/src/models/claude.ts";
import { type ActionProposal, degrees, MOVE_MS } from "../../../sandbox/src/bridge/domain.ts";
import { text } from "../../../sandbox/src/bridge/ids.ts";
import { type ControlPacket, type ControlPolicy, DecisionError, type PolicyResult, type ReadFrame, type ReviewPolicy, type ReviewResult } from "./policy.ts";
import { type CallUsage, callUsageOf, HttpError, MessagesUsage } from "../../../sandbox/src/models/wire.ts";

/**
 * Movement's system text in careful mode. It says what the answers do and nothing about any place or thing: the model judges the picture.
 */
export const CAREFUL_SYSTEM_PROMPT = `You choose the movement of lamo, a player in Minecraft, one action at a time. You see one picture of the game, the instruction to follow, what input is held now, and the last outcomes.

Reply with exactly one JSON object and nothing else:
- {"action":"move","direction":"forward","ms":500,"jump":false,"sneak":false} walks for 250, 500 or 1000 ms. direction is forward, back, left or right; left and right step sideways without turning.
- {"action":"look","yaw":-30,"pitch":0} turns the camera by degrees, relative to where it points now. Positive yaw turns right, positive pitch looks down. Each is from -90 to 90.
- {"action":"stop"} lets go of every key.
- {"action":"hand-back","reason":"unsure","why":"what does not fit"} gives the instruction back. reason is not-movement when the picture needs something other than walking, such as a menu or an item, and unsure when the instruction does not fit the picture.
- {"action":"cruise","why":"what makes steady walking fit"} hands the instruction to instinct, a fast model that keeps you moving and updates the direction often. You then look in now and then, and may take over again.

A move runs for its whole time unless a newer move or a stop replaces it. A look runs beside a move without ending it. You may add "reason" with a few words to any action.`;

/**
 * Movement's system text when it looks in on cruise. It offers two answers and no input: nothing the model says here becomes an action. Like
 * careful's, it names no place or thing.
 */
export const REVIEW_SYSTEM_PROMPT = `You look in on lamo, a player in Minecraft, while instinct, a fast model, steers its walk. You see one picture of the game, the instruction being followed, what input is held now, and the last outcomes. You move nothing now.

Reply with exactly one JSON object and nothing else:
- {"action":"keep"} lets instinct go on.
- {"action":"take-over","why":"what does not fit"} ends the walk it is steering. From then on you choose each action yourself, one at a time, and may hand the instruction back to instinct later.`;

export type CarefulOptions = {
	readFrame: ReadFrame;
	endpoint: ClaudeEndpoint;
	/** Default: Sonnet 5.5, adaptive thinking at medium effort. */
	spec?: ModelSpec;
	fetch?: typeof globalThis.fetch;
	timeoutMs?: number;
};

const fail = (why: "parse" | "transport" | "refused" | "timeout" | "aborted", message: string, usage?: CallUsage): Result<never, DecisionError> => Result.err(new DecisionError({ why, message, usage }));

const Angle = Type.Integer({ minimum: -90, maximum: 90 });

const Reason = Type.Optional(Type.String({ maxLength: 200 }));

const MoveSchema = Type.Object({
	action: Type.Literal("move"),
	direction: Type.Union([Type.Literal("forward"), Type.Literal("back"), Type.Literal("left"), Type.Literal("right")]),
	ms: Type.Union(MOVE_MS.map((ms) => Type.Literal(ms))),
	jump: Type.Optional(Type.Boolean()),
	sneak: Type.Optional(Type.Boolean()),
	reason: Reason,
});

const LookSchema = Type.Object({ action: Type.Literal("look"), yaw: Angle, pitch: Type.Optional(Angle), reason: Reason });

const StopSchema = Type.Object({ action: Type.Literal("stop"), reason: Reason });

const HandBackSchema = Type.Object({ action: Type.Literal("hand-back"), reason: Type.Union([Type.Literal("not-movement"), Type.Literal("unsure")]), why: Type.String({ minLength: 1 }) });

const CruiseSchema = Type.Object({ action: Type.Literal("cruise"), why: Type.String({ minLength: 1 }) });

const AnswerSchema = Type.Union([MoveSchema, LookSchema, StopSchema, HandBackSchema, CruiseSchema]);

const ReviewAnswerSchema = Type.Union([Type.Object({ action: Type.Literal("keep") }), Type.Object({ action: Type.Literal("take-over"), why: Type.String({ minLength: 1 }) })]);

const ResponseSchema = Type.Object({ content: Type.Array(Type.Object({ type: Type.String(), text: Type.Optional(Type.String()) })), usage: MessagesUsage });

/** The packet as text: the same fields every movement request carries (ADR-0030), and the optional reads only when the run has them. */
export function carefulText(packet: ControlPacket): string {
	const held = packet.input.running === null ? "nothing" : `${packet.input.running}, ${packet.input.remainingMs} ms left`;
	const own = packet.outcomes.filter((o) => !packet.mindActions.includes(o));
	const outcomes = own.length === 0 ? "none yet" : own.map((o, i) => `${i + 1}. ${o}`).join("\n");
	const lines = [`The picture is ${packet.ageMs} ms old.`, `Instruction: ${packet.instruction}`, `Held now: ${held}`, `Last outcomes:\n${outcomes}`, `Screen: ${packet.screen}`];

	if (packet.damage !== null) lines.push(`Health dropped from ${packet.damage.from} to ${packet.damage.to}.`);

	if (packet.mindActions.length > 0) lines.push(`Since your last request the mind, which gave you the instruction, acted directly:\n${packet.mindActions.map((line, i) => `${i + 1}. ${line}`).join("\n")}`);

	if (packet.heightGrid !== null) lines.push(`Height grid:\n${packet.heightGrid}`);

	if (packet.crosshair !== null) lines.push(packet.crosshair);

	if (packet.entities !== null) lines.push(packet.entities);

	return lines.join("\n");
}

/** The request of one careful decision, or of a review under its own system text. The picture comes first, then the text, as in every request here. */
export function carefulRequest(spec: ModelSpec, packet: ControlPacket, frame: Uint8Array, system: string = CAREFUL_SYSTEM_PROMPT) {
	return {
		model: spec.id,
		max_tokens: spec.maxTokens,
		system,
		...thinkingFields(spec.thinking),
		messages: [
			{
				role: "user" as const,
				content: [
					{ type: "image" as const, source: { type: "base64" as const, media_type: "image/png", data: Buffer.from(frame).toString("base64") } },
					{ type: "text" as const, text: carefulText(packet) },
				],
			},
		],
	};
}

const jsonOf = (reply: string): Result<JsonValue, Error> => {
	const body = reply.trim().replace(/^```(?:json)?/u, "").replace(/```$/u, "").trim();

	// SAFETY: JSON.parse yields JSON data; the caller's schema check is what narrows it.
	return Result.try(() => JSON.parse(body) as JsonValue);
};

/** Reads the reply text into one bounded action, a hand-back or a cruise switch. Anything else is a parse failure. */
export function parseCarefulAnswer(reply: string, usage: CallUsage | null): Result<PolicyResult, DecisionError> {
	const parsed = jsonOf(reply);

	if (parsed.isErr() || !Value.Check(AnswerSchema, parsed.value)) return fail("parse", "the movement reply is not a move, a look, a stop, a hand-back or a cruise switch", usage ?? undefined);
	const raw = parsed.value;
	const act = (proposal: ActionProposal): Result<PolicyResult, DecisionError> => Result.ok({ kind: "act", proposal, confidence: null, usage });

	switch (raw.action) {
		case "move":
			return act({ intent: { kind: "move", direction: raw.direction, gait: raw.sneak === true ? "sneak" : "walk", jump: raw.jump === true, duration: raw.ms }, stopWhen: [], reason: text(raw.reason ?? "move", 60) });
		case "look":
			return act({ intent: { kind: "look", yaw: degrees(raw.yaw), pitch: degrees(raw.pitch ?? 0), overMs: 0 }, stopWhen: [], reason: text(raw.reason ?? "look", 60) });
		case "stop":
			return act({ intent: { kind: "stop" }, stopWhen: [], reason: text(raw.reason ?? "stop", 60) });
		case "hand-back":
			return Result.ok({ kind: "hand-back", reason: raw.reason, why: text(raw.why, 120), usage });
		case "cruise":
			return Result.ok({ kind: "switch", mode: "cruise", why: text(raw.why, 120), usage });
	}
}

/** Reads a review's reply: keep, or take over with why. Anything else is a parse failure, never an input. */
export function parseReviewAnswer(reply: string, usage: CallUsage | null): Result<ReviewResult, DecisionError> {
	const parsed = jsonOf(reply);

	if (parsed.isErr() || !Value.Check(ReviewAnswerSchema, parsed.value)) return fail("parse", "the review reply is not keep or take-over", usage ?? undefined);
	const raw = parsed.value;

	return Result.ok(raw.action === "keep" ? { kind: "keep", usage } : { kind: "switch", mode: "careful", why: text(raw.why, 120), usage });
}

/** One request on the Claude endpoint under `system`, and the reply read by `parse`. The key stays in this closure. */
function askClaude<T>(options: CarefulOptions, system: string, parse: (reply: string, usage: CallUsage | null) => Result<T, DecisionError>) {
	const { readFrame, endpoint, spec = SONNET_MEDIUM, fetch: send = globalThis.fetch, timeoutMs = 20_000 } = options;
	const secret = endpoint.apiKey;

	return async (packet: ControlPacket, signal: AbortSignal): Promise<Result<T, DecisionError>> => {
		const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

		const sent = await Result.tryPromise(() =>
			send(`${endpoint.baseUrl.replace(/\/+$/u, "")}/v1/messages`, {
				method: "POST",
				headers: { "x-api-key": secret, Authorization: `Bearer ${secret}`, "anthropic-version": "2023-06-01", "content-type": "application/json" },
				body: JSON.stringify(carefulRequest(spec, packet, readFrame(packet.image), system)),
				signal: limit,
			}),
		);

		if (sent.isErr()) return fail(signal.aborted ? "aborted" : limit.aborted ? "timeout" : "transport", String(sent.error.message).split(secret).join("[redacted]"));
		const response = sent.value;

		if (!response.ok) {
			const error = new HttpError(response.status, response.headers, (await response.text()).split(secret).join("[redacted]"));

			return fail([400, 401, 403, 422].includes(response.status) ? "refused" : "transport", error.message);
		}

		// SAFETY: a response body that parses is JSON data; the schema check on the next lines is what narrows it.
		const body = await Result.tryPromise(() => response.json() as Promise<JsonValue>);

		if (body.isErr() || !Value.Check(ResponseSchema, body.value)) return fail("parse", "the endpoint's answer is not a messages response");
		const reply = body.value.content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");

		return parse(reply, callUsageOf(body.value.usage));
	};
}

/** Movement in careful mode on an ordinary Claude model through the Claude endpoint: one request per decision. */
export function carefulMovement(options: CarefulOptions): ControlPolicy {
	return { propose: askClaude(options, CAREFUL_SYSTEM_PROMPT, parseCarefulAnswer) };
}

/** Movement's review in cruise on the same model and endpoint as `carefulMovement`: the same request under its own system text, and only two answers. */
export function carefulReview(options: CarefulOptions): ReviewPolicy {
	return { review: askClaude(options, REVIEW_SYSTEM_PROMPT, parseReviewAnswer) };
}
