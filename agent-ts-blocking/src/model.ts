import { homedir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	createModels,
	createProvider,
	type Model,
	type Models,
	type ProviderStreams,
	type StreamOptions,
	type ToolCall,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { actArgs, type Reply, parseReply } from "./controls.ts";
import { type Prompts, stepText } from "./prompt.ts";
import { episodeView, type EpisodeView } from "./view.ts";

export const ENDPOINT_URL = "http://model-endpoint.example";
export const PROVIDER_ID = "claude";
const MODELS_FILE = join(homedir(), ".prime/agent/models.json");
/** `CALL_LIMIT_S` in v0.1's `agent/sonnet.py`: no retry, a call that takes longer fails the step. */
export const CALL_LIMIT_MS = 8000;

export type ModelSpec = { id: string; effort: "low" | "medium" | "high"; maxTokens: number };

/** Claude Sonnet 5.5 with adaptive thinking at medium effort, as in v0.1's `agent/sonnet.py`. */
export const SONNET_5_5: ModelSpec = { id: "claude-sonnet-5-5", effort: "medium", maxTokens: 1024 };

/** The Messages request of one decision. The same body `build_request` made in v0.1's `agent/sonnet.py` for the same prompt files. */
export function buildRequest(spec: ModelSpec, prompts: Prompts, view: EpisodeView) {
	return {
		model: spec.id,
		max_tokens: spec.maxTokens,
		system: prompts.system,
		thinking: { type: "adaptive" },
		output_config: { effort: spec.effort },
		messages: [
			{
				role: "user",
				content: [
					{ type: "image", source: { type: "base64", media_type: view.frame.mimeType, data: view.frame.data } },
					{ type: "text", text: stepText(prompts.step, view.objective, view.memory) },
				],
			},
		],
	};
}

/** The usage object of the API, as far as the step log needs it. */
type ApiUsage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens_details?: { thinking_tokens?: number } };

type ApiReply = { text: string; usage: ApiUsage };

/** One non-streaming call to the endpoint. Throws on a bad status, a timeout or an abort. */
export async function askEndpoint(request: object, apiKey: string, baseUrl: string, limitMs: number, signal?: AbortSignal): Promise<ApiReply> {
	const limit = AbortSignal.timeout(limitMs);
	const response = await fetch(`${baseUrl}/v1/messages`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-api-key": apiKey, authorization: `Bearer ${apiKey}`, "anthropic-version": "2023-06-01" },
		body: JSON.stringify(request),
		signal: signal === undefined ? limit : AbortSignal.any([limit, signal]),
	});
	if (!response.ok) throw new Error(`HTTPStatusError: ${response.status}`);
	const body = (await response.json()) as { content: { type: string; text?: string }[]; usage?: ApiUsage };
	return { text: body.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join(""), usage: body.usage ?? {} };
}

const usageOf = (api: ApiUsage): Usage => {
	const input = api.input_tokens ?? 0;
	const output = api.output_tokens ?? 0;
	return {
		input,
		output,
		cacheRead: api.cache_read_input_tokens ?? 0,
		cacheWrite: api.cache_creation_input_tokens ?? 0,
		reasoning: api.output_tokens_details?.thinking_tokens,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
};

const errorLabel = (e: unknown): string => {
	const error = e as Error;
	return error.name === "TimeoutError" ? `timeout: ${error.name}` : `${error.name}: ${error.message}`.slice(0, 300);
};

/** A reply as the durable loop runs it: one tool call. A failed call is a `stop` that carries the error. */
function toolCallOf(reply: Reply | { error: string }, id: string): ToolCall {
	if ("error" in reply) return { type: "toolCall", id, name: "act", arguments: { control: "stop", reason: "", error: reply.error } };
	if (reply.kind === "done") return { type: "toolCall", id, name: "done", arguments: { reason: reply.reason } };
	return { type: "toolCall", id, name: "act", arguments: actArgs(reply.action) };
}

type Reader = { apiKey: string; baseUrl: string; spec: ModelSpec; prompts: Prompts; limitMs: number };

/**
 * The model API of this agent. pi-durable keeps a transcript of tool calls, and this adapter is the boundary between that
 * transcript and what the model sees. Each request is built from the objective, the newest frame and the last steps, with
 * no tools and no earlier turns. The JSON reply is parsed here, so the rest of the loop sees one tool call per decision.
 */
export function jsonReplyApi({ apiKey, baseUrl, spec, prompts, limitMs }: Reader): ProviderStreams {
	const stream = (model: Model<Api>, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream => {
		const events = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: usageOf({}),
			stopReason: "pending",
			timestamp: Date.now(),
		};
		void (async () => {
			events.push({ type: "start", partial: { ...message } });
			let outcome: Reply | { error: string };
			let text = "";
			try {
				const reply = await askEndpoint(buildRequest(spec, prompts, episodeView(context.messages)), apiKey, baseUrl, limitMs, options?.signal);
				text = reply.text;
				message.usage = usageOf(reply.usage);
				outcome = parseReply(reply.text);
			} catch (e) {
				if (options?.signal?.aborted) {
					events.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted" } });
					return;
				}
				outcome = { error: errorLabel(e) };
			}
			const call = toolCallOf(outcome, `call_${crypto.randomUUID()}`);
			message.content = text === "" ? [call] : [{ type: "text", text }, call];
			message.stopReason = "toolUse";
			events.push({ type: "toolcall_end", contentIndex: message.content.length - 1, toolCall: call, partial: { ...message } });
			events.push({ type: "done", reason: "toolUse", message });
		})();
		return events;
	};
	return { stream, streamSimple: stream };
}

export function apiKeyFromModelsFile(): string {
	const key = process.env.MODEL_API_KEY;
	if (key) return key;
	const file = JSON.parse(require("node:fs").readFileSync(MODELS_FILE, "utf8")) as { providers: Record<string, { apiKey: string }> };
	return file.providers[PROVIDER_ID]!.apiKey;
}

export function modelDefinition(spec: ModelSpec, baseUrl = ENDPOINT_URL): Model<"anthropic-messages"> {
	return {
		id: spec.id,
		name: spec.id,
		api: "anthropic-messages",
		provider: PROVIDER_ID,
		baseUrl,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: spec.maxTokens,
	};
}

/** pi-ai models for one spec on the endpoint. The key is held in a closure and never logged. */
export function createEndpointModels(spec: ModelSpec, apiKey: string, prompts: Prompts, baseUrl = ENDPOINT_URL, limitMs = CALL_LIMIT_MS): { models: Models; ref: { provider: string; modelId: string } } {
	const provider = createProvider({
		id: PROVIDER_ID,
		name: "the endpoint (Claude)",
		baseUrl,
		auth: { apiKey: { name: "the endpoint key", resolve: async () => ({ auth: { apiKey } }) } },
		models: [modelDefinition(spec, baseUrl)],
		api: jsonReplyApi({ apiKey, baseUrl, spec, prompts, limitMs }),
	});
	const models = createModels();
	models.setProvider(provider);
	return { models, ref: { provider: PROVIDER_ID, modelId: spec.id } };
}
