import { Result } from "better-result";
import type { ActionProposal } from "../domain.ts";
import { HOTBAR_KEYS } from "../domain.ts";
import { parseText, text } from "../ids.ts";
import { apiKeyFromModelsFile, type ModelSpec, ENDPOINT_URL, SONNET_LOW, thinkingFields } from "../endpoint.ts";
import { type CallUsage, DecisionError, type GuiAnswer, type GuiPacket, type GuiPolicy, type ReadFrame } from "./policy.ts";
import { HttpError } from "./wire.ts";

/**
 * The GUI controller's system text. It is short on purpose: the controller sees one screen at a time and does one thing per answer. The screen
 * text is a hint about what is open, not a way to operate it. The controller works from the picture with bounded clicks and keys.
 */
export const GUI_SYSTEM_PROMPT = `You operate menus in Minecraft for lamo, the agent. You see one picture of the game screen, a short text about what the screen shows, what the agent asked for, and your own last actions. Do one small thing at a time.

Reply with exactly one JSON object and nothing else:
- {"action":"click","x":0.5,"y":0.4,"button":"left","modifier":"none"} clicks a point. x and y are fractions of the picture's width and height from the top left. button is left or right. modifier is none or shift.
- {"action":"key","key":"close_screen"} presses a key. key is close_screen, inventory, or hotbar-1 to hotbar-9.
- {"action":"done","ok":true,"outcome":"what you did and what the screen shows now"} when the request is met, or when the screen is the game world and there is nothing left to do.
- {"action":"done","ok":false,"outcome":"why you cannot continue"} when you are stuck or the request cannot be done.

Look at the picture first; the text may be incomplete. Never invent slots. If no request was given, close the screen. The outcome is read by the agent, so say plainly what changed.`;

export type GuiSonnetOptions = {
	readFrame: ReadFrame;
	baseUrl?: string;
	spec?: ModelSpec;
	apiKey?: () => Result<string, { message: string }>;
	fetch?: typeof globalThis.fetch;
	timeoutMs?: number;
};

type Obj = { readonly [key: string]: unknown };

const asObject = (value: unknown): Obj | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Obj) : null);

const fail = (why: "parse" | "transport" | "refused" | "timeout" | "aborted", message: string): Result<never, DecisionError> => Result.err(new DecisionError({ why, message }));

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

const KEYS: readonly string[] = ["close_screen", "inventory", ...HOTBAR_KEYS];

/** Reads the reply text into a GUI answer. Anything else is a parse failure. */
export function parseGuiAnswer(reply: string, packet: GuiPacket, usage: CallUsage | null): Result<GuiAnswer, DecisionError> {
	const body = reply.trim().replace(/^```(?:json)?/u, "").replace(/```$/u, "").trim();
	const parsed = Result.try(() => JSON.parse(body) as unknown);
	const raw = parsed.isOk() ? asObject(parsed.value) : null;

	if (raw === null) return fail("parse", "the GUI reply is not one JSON object");
	const act = (proposal: ActionProposal): Result<GuiAnswer, DecisionError> => Result.ok({ kind: "act", proposal, usage });
	const reason = text(typeof raw.reason === "string" ? raw.reason : String(raw.action), 60);

	switch (raw.action) {
		case "click": {
			const { x, y } = raw;

			if (typeof x !== "number" || typeof y !== "number" || x < 0 || x > 1 || y < 0 || y > 1) return fail("parse", "click needs x and y from 0 to 1");
			const button = raw.button === "right" ? "right" : "left";
			const modifier = raw.modifier === "shift" ? "shift" : "none";

			return act({ intent: { kind: "ui-click", at: { x, y }, button, modifier, screenEvidence: packet.observation }, stopWhen: [], reason });
		}

		case "key": {
			const key = typeof raw.key === "string" ? KEYS.find((k) => k === raw.key) : undefined;

			if (key === undefined) return fail("parse", `key is one of ${KEYS.join(", ")}`);

			return act({ intent: { kind: "tap", key: key as "inventory" }, stopWhen: [], reason });
		}

		case "done": {
			const outcome = parseText("outcome", typeof raw.outcome === "string" ? raw.outcome : "", 300);

			return outcome.isErr() ? fail("parse", "done needs an outcome") : Result.ok({ kind: "done", ok: raw.ok !== false, outcome: outcome.value, usage });
		}

		default:
			return fail("parse", "action is click, key or done");
	}
}

/** The GUI controller on Sonnet 5.5 at low effort, through the endpoint. The key stays in this closure. */
export function sonnetGui(options: GuiSonnetOptions): GuiPolicy {
	const { readFrame, baseUrl = ENDPOINT_URL, spec = SONNET_LOW, fetch: send = globalThis.fetch, timeoutMs = 20_000 } = options;
	const key = options.apiKey ?? apiKeyFromModelsFile;

	return {
		async propose(packet, signal) {
			const apiKey = key();

			if (apiKey.isErr()) return fail("refused", apiKey.error.message);
			const secret = apiKey.value;
			const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

			const sent = await Result.tryPromise(() =>
				send(`${baseUrl.replace(/\/+$/u, "")}/v1/messages`, {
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

			const body = (await response.json()) as { content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number } };
			const reply = (body.content ?? []).map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");
			const usage: CallUsage = { inputTokens: body.usage?.input_tokens ?? 0, outputTokens: body.usage?.output_tokens ?? 0, costUsd: null };

			return parseGuiAnswer(reply, packet, usage);
		},
	};
}
