import { type Brain, type ModelRequest, type ModelSpec, ModelError, SONNET_5_5_SUMMARIZED, thinkingFields } from "../../model.ts";
import { renderDriverText, type DriverPacket } from "../packet.ts";
import { parseDecisionReply, scopeOf } from "../reply.ts";
import { DRIVER_SYSTEM_PROMPT } from "./driver-prompt.ts";
import { DecisionError, type Driver, type ReadFrame } from "./policy.ts";

/** The whole request of one driver call: one user turn, every picture first (oldest to newest), then the packet text. A recorder logs this value. */
export function driverRequest(spec: ModelSpec, packet: DriverPacket, images: readonly Uint8Array[]): ModelRequest {
	return {
		model: spec.id,
		max_tokens: spec.maxTokens,
		system: DRIVER_SYSTEM_PROMPT,
		...thinkingFields(spec.thinking),
		messages: [
			{
				role: "user",
				content: [
					...images.map((image) => ({ type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: Buffer.from(image).toString("base64") } })),
					{ type: "text", text: renderDriverText(packet) },
				],
			},
		],
	};
}

/** How big a request was. `chars` counts the system prompt and the text, `bytes` the raw bytes of the pictures. */
export type WireSize = { chars: number; imageCount: number; bytes: number };

export function wireSize(request: ModelRequest, images: readonly Uint8Array[]): WireSize {
	const text = request.messages.flatMap((message) => message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])));
	return { chars: request.system.length + text.reduce((sum, t) => sum + t.length, 0), imageCount: images.length, bytes: images.reduce((sum, image) => sum + image.length, 0) };
}

/** The service said no to this request, and sending it again will not change that. Other HTTP errors may pass. */
const REFUSED_STATUSES = [400, 401, 403, 422];

function failureOf(error: unknown, signal: AbortSignal): DecisionError {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof ModelError) return new DecisionError(REFUSED_STATUSES.includes(error.status) ? "refused" : "transport", message);
	if (signal.aborted) return new DecisionError(signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "timeout" : "aborted", message);
	const name = error instanceof Error ? error.name : "";
	if (name === "TimeoutError") return new DecisionError("timeout", message);
	if (name === "AbortError") return new DecisionError("aborted", message);
	return new DecisionError("transport", message);
}

export type SonnetDriverOptions = { brain: Brain; spec?: ModelSpec; readFrame: ReadFrame; onRequest?: (size: WireSize) => void };

/** The driver, and the size of the request it sent last. */
export type SizedDriver = Driver & { readonly lastRequest: WireSize | null };

/**
 * The Sonnet driver. `brain` is the transport: `endpointBrain(apiKeyFromModelsFile())` for real, a scripted one in tests.
 * Wrap the brain to record the raw exchange: the driver sees only the reply text. Every request reports its size to `onRequest`.
 */
export function sonnetDriver({ brain, spec = SONNET_5_5_SUMMARIZED, readFrame, onRequest }: SonnetDriverOptions): SizedDriver {
	let lastRequest: WireSize | null = null;
	return {
		get lastRequest() {
			return lastRequest;
		},
		async decide({ packet, signal }) {
			if (signal.aborted) throw failureOf(signal.reason, signal);
			const images = packet.images.map(readFrame);
			const request = driverRequest(spec, packet, images);
			lastRequest = wireSize(request, images);
			onRequest?.(lastRequest);
			const reply = await brain(request, signal).catch((error: unknown) => {
				throw failureOf(error, signal);
			});
			if (reply.response?.body.stop_reason === "refusal") throw new DecisionError("refused", "the model refused to answer");
			const parsed = parseDecisionReply(reply.text, scopeOf(packet));
			if (!parsed.ok) throw new DecisionError("parse", parsed.error);
			return parsed.value;
		},
	};
}
