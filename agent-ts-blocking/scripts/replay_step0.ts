// Sends the recorded lava-start frame N times through the harness's own model path and prints one JSON line per call.
// Usage: bun scripts/replay_step0.ts <png> <n> [concurrency]
import { readFileSync } from "node:fs";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { apiKeyFromModelsFile, CALL_LIMIT_MS, jsonReplyApi, modelDefinition, ENDPOINT_URL, SONNET_5_5 } from "../src/model.ts";
import { loadPrompts, PROMPT_DIR } from "../src/prompt.ts";

const [pngPath, count, concurrency = "4"] = process.argv.slice(2) as [string, string, string?];
const api = jsonReplyApi({ apiKey: apiKeyFromModelsFile(), baseUrl: ENDPOINT_URL, spec: SONNET_5_5, prompts: loadPrompts(process.env.PROMPTS ?? PROMPT_DIR), limitMs: CALL_LIMIT_MS });
const context = {
	messages: [
		{
			role: "user",
			content: [
				{ type: "text", text: "walk to the gold block" },
				{ type: "image", data: readFileSync(pngPath).toString("base64"), mimeType: "image/png" },
			],
			timestamp: Date.now(),
		},
	],
} as unknown as TranscriptContext;

async function once(): Promise<void> {
	const started = performance.now();
	const message = await api.streamSimple(modelDefinition(SONNET_5_5), context).result();
	const call = message.content.find((block) => block.type === "toolCall");
	const args = (call?.type === "toolCall" ? call.arguments : {}) as Record<string, unknown>;
	console.log(
		JSON.stringify({
			path: "ts",
			control: args.control,
			amount: args.duration_ms ?? args.turn_deg ?? null,
			reason: args.reason,
			error: args.error ?? null,
			thinking_tokens: message.usage.reasoning ?? 0,
			output_tokens: message.usage.output,
			latency_ms: Math.round(performance.now() - started),
		}),
	);
}

let left = Number(count);
await Promise.all(
	Array.from({ length: Number(concurrency) }, async () => {
		while (left-- > 0) await once();
	}),
);
