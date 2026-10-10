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
export type Thinking = { kind: "adaptive"; effort: Effort } | { kind: "between_tools"; effort: Effort } | { kind: "disabled" };

export type ModelSpec = { id: string; thinking: Thinking; maxTokens: number };

/** v0.1's model: `MODEL`, `thinking` and `output_config` of `build_request` in `agent/sonnet.py` (tag `v0.1`). */
export const SONNET_5_5: ModelSpec = { id: "claude-sonnet-5-5", thinking: { kind: "adaptive", effort: "medium" }, maxTokens: 1024 };
export const HAIKU_5_5: ModelSpec = { id: "claude-haiku-5-5", thinking: { kind: "disabled" }, maxTokens: 1024 };
export const SONNET_5_5_FAST: ModelSpec = { id: "claude-sonnet-5-5", thinking: { kind: "between_tools", effort: "low" }, maxTokens: 1024 };
export const MODEL_SPECS = { sonnet: SONNET_5_5, "sonnet-low": SONNET_5_5_FAST, haiku: HAIKU_5_5 } as const;
export type ModelName = keyof typeof MODEL_SPECS;

type ThinkingFields = { thinking: { type: string }; output_config?: { effort: Effort } };

/** The request fields for a thinking setting. Omitting them is not "off": Haiku 5.5 then thinks by default. */
export function thinkingFields(thinking: Thinking): ThinkingFields {
	if (thinking.kind === "disabled") return { thinking: { type: "disabled" } };
	return { thinking: { type: thinking.kind }, output_config: { effort: thinking.effort } };
}

export type ModelRequest = {
	model: string;
	max_tokens: number;
	system: string;
	thinking: { type: string };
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

export type Reply = { text: string; usage: JsonObject };

/** One model call. It rejects on any failure, and on `signal`. */
export type Brain = (request: ModelRequest, signal: AbortSignal) => Promise<Reply>;

export function apiKeyFromModelsFile(): string {
	const key = process.env.MODEL_API_KEY;
	if (key) return key;
	const file = JSON.parse(readFileSync(MODELS_FILE, "utf8")) as { providers: Record<string, { apiKey: string }> };
	return file.providers["claude"]!.apiKey;
}

type MessagesBody = { content: { type: string; text?: string }[]; usage?: JsonObject };

/** A plain non-streaming call to the endpoint, as `Endpoint.text` in v0.1's `agent/sonnet.py` made it. The key stays in this closure. */
export function endpointBrain(apiKey: string, baseUrl = ENDPOINT_URL): Brain {
	const headers = { "x-api-key": apiKey, Authorization: `Bearer ${apiKey}`, "anthropic-version": "2023-06-01", "content-type": "application/json" };
	return async (request, signal) => {
		const response = await fetch(`${baseUrl}/v1/messages`, { method: "POST", headers, body: JSON.stringify(request), signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
		const body = (await response.json()) as MessagesBody;
		const text = body.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
		return { text, usage: body.usage ?? {} };
	};
}
