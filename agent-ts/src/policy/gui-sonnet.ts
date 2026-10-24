import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result } from "better-result";
import { Value } from "typebox/value";
import type { ActionProposal } from "../../../sandbox/src/bridge/domain.ts";
import { HOTBAR_KEYS } from "../../../sandbox/src/bridge/domain.ts";
import { parseText, text } from "../../../sandbox/src/bridge/ids.ts";
import { type ClaudeEndpoint, type ModelSpec, SONNET_LOW, thinkingFields } from "../../../sandbox/src/models/claude.ts";
import { DecisionError, type GuiAnswer, type GuiPacket, type GuiPolicy, type ReadFrame } from "./policy.ts";
import { type CallUsage, callUsageOf, HttpError, MessagesUsage } from "../../../sandbox/src/models/wire.ts";

/**
 * The GUI controller's system text. It is short on purpose: the controller sees one screen at a time and does one thing per answer. The screen
 * text identifies visible slots. The controller works from the picture and that text with bounded clicks and keys.
 */
export const GUI_SYSTEM_PROMPT = `You operate menus in Minecraft for lamo, the agent. You see one picture of the game screen, a short text about what the screen shows, what the agent asked for, and your own last actions. Do one small thing at a time.

Reply with exactly one JSON object and nothing else:
- {"action":"click","x":0.5,"y":0.4,"button":"left","modifier":"none"} clicks a point. x and y are fractions of the picture's width and height from the top left. button is left or right. modifier is none or shift.
- {"action":"click","slot":9,"button":"left","modifier":"none"} clicks the visible menu slot with that number. Use the slot numbers in the screen text, including empty destinations. Left click picks up or places a stack. Right click takes half or places one. Shift-click transfers a stack as in the game. Craft by placing ingredients in the visible crafting grid and clicking its result.
- {"action":"key","key":"close_screen"} presses a key. key is close_screen, inventory, or hotbar-1 to hotbar-9.
- {"action":"done","ok":true,"outcome":"what you did and what the screen shows now"} when the request is met, or when the screen is the game world and there is nothing left to do.
- {"action":"done","ok":false,"outcome":"why you cannot continue"} when you are stuck or the request cannot be done.

Look at the picture first; the text may be incomplete. Never invent slots. If no request was given, close the screen. The outcome is read by the agent, so say plainly what changed.`;

export type GuiSonnetOptions = {
	readFrame: ReadFrame;
	endpoint: ClaudeEndpoint;
	spec?: ModelSpec;
	fetch?: typeof globalThis.fetch;
	timeoutMs?: number;
};

const fail = (why: "parse" | "transport" | "refused" | "timeout" | "aborted", message: string): Result<never, DecisionError> => Result.err(new DecisionError({ why, message }));

const Fraction = Type.Number({ minimum: 0, maximum: 1 });

const ClickFields = { action: Type.Literal("click"), button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right")])), modifier: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("shift")])), reason: Type.Optional(Type.String()) };

const ClickSchema = Type.Union([
	Type.Object({ ...ClickFields, x: Fraction, y: Fraction }, { additionalProperties: false }),
	Type.Object({ ...ClickFields, slot: Type.Integer({ minimum: 0, maximum: 999 }) }, { additionalProperties: false }),
]);

const KeySchema = Type.Object({ action: Type.Literal("key"), key: Type.Union([Type.Literal("close_screen"), Type.Literal("inventory"), ...HOTBAR_KEYS.map((k) => Type.Literal(k))]), reason: Type.Optional(Type.String()) });

const DoneSchema = Type.Object({ action: Type.Literal("done"), ok: Type.Optional(Type.Boolean()), outcome: Type.String({ minLength: 1 }) });

const AnswerSchema = Type.Union([ClickSchema, KeySchema, DoneSchema]);

const ResponseSchema = Type.Object({ content: Type.Array(Type.Object({ type: Type.String(), text: Type.Optional(Type.String()) })), usage: MessagesUsage });

/** The request of one GUI call. The picture comes first, then the text, as in every request here. */
export function guiRequest(spec: ModelSpec, packet: GuiPacket, frame: Uint8Array) {
	const recent = packet.recent.length === 0 ? "none yet" : packet.recent.map((r, i) => `${i + 1}. ${r}`).join("\n");

	return {
		model: spec.id,
		max_tokens: spec.maxTokens,
		system: GUI_SYSTEM_PROMPT,
		...thinkingFields(spec.thinking),
		messages: [
			{
				role: "user" as const,
				content: [
					{ type: "image" as const, source: { type: "base64" as const, media_type: "image/png", data: Buffer.from(frame).toString("base64") } },
					{ type: "text" as const, text: `The picture is ${packet.ageMs} ms old.\n${packet.screenText}\nThe agent asked: ${packet.instruction ?? "nothing in particular"}\nYour last actions:\n${recent}` },
				],
			},
		],
	};
}

/** Reads the reply text into a GUI answer. Anything else is a parse failure. */
export function parseGuiAnswer(reply: string, packet: GuiPacket, usage: CallUsage | null): Result<GuiAnswer, DecisionError> {
	const body = reply.trim().replace(/^```(?:json)?/u, "").replace(/```$/u, "").trim();
	// SAFETY: JSON.parse yields JSON data; the schema check on the next lines is what narrows it.
	const parsed = Result.try(() => JSON.parse(body) as JsonValue);

	if (parsed.isErr()) return fail("parse", "the GUI reply is not JSON");
	const raw = parsed.value;

	if (!Value.Check(AnswerSchema, raw)) return fail("parse", "the GUI reply is not a click, a key press or done");
	const act = (proposal: ActionProposal): Result<GuiAnswer, DecisionError> => Result.ok({ kind: "act", proposal, usage });

	if (raw.action === "click") {
		return act({ intent: { kind: "ui-click", at: "slot" in raw ? { slot: raw.slot } : { x: raw.x, y: raw.y }, button: raw.button ?? "left", modifier: raw.modifier ?? "none", screenEvidence: packet.observation }, stopWhen: [], reason: text(raw.reason ?? "click", 60) });
	}

	if (raw.action === "key") return act({ intent: { kind: "tap", key: raw.key }, stopWhen: [], reason: text(raw.reason ?? raw.key, 60) });
	const outcome = parseText("outcome", raw.outcome, 300);

	return outcome.isErr() ? fail("parse", "done needs an outcome") : Result.ok({ kind: "done", ok: raw.ok !== false, outcome: outcome.value, usage });
}

/** The GUI controller on Sonnet 5.5 at low effort, through the Claude endpoint. The key stays in this closure. */
export function sonnetGui(options: GuiSonnetOptions): GuiPolicy {
	const { readFrame, endpoint, spec = SONNET_LOW, fetch: send = globalThis.fetch, timeoutMs = 20_000 } = options;
	const secret = endpoint.apiKey;

	return {
		async propose(packet, signal) {
			const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

			const sent = await Result.tryPromise(() =>
				send(`${endpoint.baseUrl.replace(/\/+$/u, "")}/v1/messages`, {
					method: "POST",
					headers: { "x-api-key": secret, Authorization: `Bearer ${secret}`, "anthropic-version": "2023-06-01", "content-type": "application/json" },
					body: JSON.stringify(guiRequest(spec, packet, readFrame(packet.image))),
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
			const usage = callUsageOf(body.value.usage);

			return parseGuiAnswer(reply, packet, usage);
		},
	};
}
