import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";
import { stepText, type Prompts, type Remembered } from "./prompt.ts";

export const ENDPOINT_URL = "http://model-endpoint.example";
const MODELS_FILE = join(homedir(), ".prime/agent/models.json");

type Effort = "low" | "medium" | "high";

/**
 * How the model thinks. Sonnet 5.5 rejects `disabled`, so its lowest setting is `between_tools`.
 * Haiku 5.5 accepts `disabled` but rejects `between_tools`.
 */
export type Thinking = { kind: "adaptive"; effort: Effort; display?: "summarized" } | { kind: "between_tools"; effort: Effort } | { kind: "disabled" };

export type ModelSpec = { id: string; thinking: Thinking; maxTokens: number };

/** v0.1's model: `MODEL`, `thinking` and `output_config` of `build_request` in `agent/sonnet.py` (tag `v0.1`). */
export const SONNET_5_5: ModelSpec = { id: "claude-sonnet-5-5", thinking: { kind: "adaptive", effort: "medium" }, maxTokens: 1024 };
export const HAIKU_5_5: ModelSpec = { id: "claude-haiku-5-5", thinking: { kind: "disabled" }, maxTokens: 1024 };
export const SONNET_5_5_FAST: ModelSpec = { id: "claude-sonnet-5-5", thinking: { kind: "between_tools", effort: "low" }, maxTokens: 1024 };
/**
 * The default for runs. It is `SONNET_5_5` plus `display: "summarized"`, which makes the API return the readable summary of its thinking
 * (it is "omitted" by default on Sonnet 5.5). On 80 calls each, thinking rate, thinking tokens and latency did not differ (README).
 */
export const SONNET_5_5_SUMMARIZED: ModelSpec = { ...SONNET_5_5, thinking: { kind: "adaptive", effort: "medium", display: "summarized" } };
export const MODEL_SPECS = { sonnet: SONNET_5_5_SUMMARIZED, "sonnet-v01": SONNET_5_5, "sonnet-low": SONNET_5_5_FAST, haiku: HAIKU_5_5 } as const;
export type ModelName = keyof typeof MODEL_SPECS;

type ThinkingFields = { thinking: { type: string; display?: string }; output_config?: { effort: Effort } };

/** The request fields for a thinking setting. Omitting them is not "off": Haiku 5.5 then thinks by default. */
export function thinkingFields(thinking: Thinking): ThinkingFields {
	if (thinking.kind === "disabled") return { thinking: { type: "disabled" } };
	const display = thinking.kind === "adaptive" && thinking.display !== undefined ? { display: thinking.display } : {};
	return { thinking: { type: thinking.kind, ...display }, output_config: { effort: thinking.effort } };
}

export type ModelRequest = {
	model: string;
	max_tokens: number;
	system: string;
	thinking: { type: string; display?: string };
	output_config?: { effort: Effort };
	messages: { role: "user"; content: ({ type: "image"; source: { type: "base64"; media_type: "image/png" | "image/jpeg"; data: string } } | { type: "text"; text: string })[] }[];
};

export type StepContext = { objective: string; memory: readonly Remembered[]; owner: readonly string[]; image: Uint8Array };

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];
/** `media_type` of v0.1's `agent/sonnet.py`: PNG when the bytes start like one, otherwise JPEG. */
const mediaTypeOf = (image: Uint8Array): "image/png" | "image/jpeg" => (PNG_MAGIC.every((byte, i) => image[i] === byte) ? "image/png" : "image/jpeg");

/** The whole request of one step, shaped like `build_request` in v0.1's `agent/sonnet.py`: one user turn, the frame first, then the text. */
export function buildRequest(spec: ModelSpec, prompts: Prompts, step: StepContext): ModelRequest {
	return {
		model: spec.id,
		max_tokens: spec.maxTokens,
		system: prompts.system,
		...thinkingFields(spec.thinking),
		messages: [
			{
				role: "user",
				content: [
					{ type: "image", source: { type: "base64", media_type: mediaTypeOf(step.image), data: Buffer.from(step.image).toString("base64") } },
					{ type: "text", text: stepText(prompts, step.objective, step.memory, step.owner) },
				],
			},
		],
	};
}

/** What the endpoint answered, kept whole for the run log. Response headers only: the request headers carry the key. */
export type RawResponse = { status: number; headers: Record<string, string>; body: JsonObject };

/** `response` is absent for brains that do not call an endpoint, such as the scripted ones in tests. */
export type Reply = { text: string; usage: JsonObject; response?: RawResponse };

/** A non-2xx answer. The run log keeps the whole body, the message only its start. */
export class ModelError extends Error {
	override readonly name = "ModelError";
	constructor(
		readonly status: number,
		readonly headers: Record<string, string>,
		readonly body: string,
	) {
		super(`HTTP ${status}: ${body.slice(0, 200)}`);
	}
}

/** One model call. It rejects on any failure, and on `signal`. */
export type Brain = (request: ModelRequest, signal: AbortSignal) => Promise<Reply>;

export function apiKeyFromModelsFile(): string {
	const key = process.env.MODEL_API_KEY;
	if (key) return key;
	const file = JSON.parse(readFileSync(MODELS_FILE, "utf8")) as { providers: Record<string, { apiKey: string }> };
	return file.providers["claude"]!.apiKey;
}

type MessagesBody = JsonObject & { content: { type: string; text?: string }[]; usage?: JsonObject };

const headersOf = (headers: Headers): Record<string, string> => Object.fromEntries([...headers].filter(([name]) => name !== "set-cookie"));

/** A plain non-streaming call to the endpoint, as `Endpoint.text` in v0.1's `agent/sonnet.py` made it. The key stays in this closure. */
export function endpointBrain(apiKey: string, baseUrl = ENDPOINT_URL): Brain {
	const headers = { "x-api-key": apiKey, Authorization: `Bearer ${apiKey}`, "anthropic-version": "2023-06-01", "content-type": "application/json" };
	return async (request, signal) => {
		const response = await fetch(`${baseUrl}/v1/messages`, { method: "POST", headers, body: JSON.stringify(request), signal });
		if (!response.ok) throw new ModelError(response.status, headersOf(response.headers), await response.text());
		const body = (await response.json()) as MessagesBody;
		const text = body.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
		return { text, usage: body.usage ?? {}, response: { status: response.status, headers: headersOf(response.headers), body } };
	};
}
