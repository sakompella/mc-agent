import type { Message, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { ControlPacket } from "../src/policy/policy.ts";
import { claudeProvider, HAIKU_MEDIUM, SONNET_MEDIUM } from "../../sandbox/src/models/claude.ts";
import { carefulRequest } from "../src/policy/careful.ts";
import { controlContext } from "../src/policy/classifier.ts";
import { deciderModel, deciderRequest } from "../../sandbox/src/models/decider.ts";
import { haikuMockModel, haikuRequest } from "../src/policy/haiku-mock.ts";
import { Harness, type HarnessOptions } from "../src/sim/harness.ts";

export type MainRequest = { context: TranscriptContext; options: SimpleStreamOptions | undefined };

/** Records every request the main model is sent, with its system text, tools and messages as they stand when it is sent. */
export function captureMainRequests(h: Harness): MainRequest[] {
	const calls: MainRequest[] = [];
	const { provider } = h.faux;
	const streamSimple = provider.streamSimple.bind(provider);
	provider.streamSimple = (model, context, streamOptions) => {
		calls.push({ context: structuredClone(context), options: streamOptions });

		return streamSimple(model, context, streamOptions);
	};

	return calls;
}

/**
 * The complete request bodies of a fixed simulated run, as the live adapters would send them: the main model's Anthropic Messages body
 * (built by pi-ai's own adapter through the Claude provider, stopped before it is sent) and, for every movement packet, the Decider's and the
 * Haiku controller's bodies with the frame's real bytes, then after all of those the careful movement bodies of the same packets, on Sonnet
 * and on Haiku at medium effort. One JSON document per line.
 *
 * Two things in a simulated run are random and are fixed here: the faux model's tool-call ids, renamed `tool-1`, `tool-2`, ... in order of
 * appearance, and pi-durable's session id. Nothing else is touched. It uses only code that already existed at 672b283, so the same file
 * makes the baseline from that commit (see requests.test.ts).
 */
export async function fixedRunBodies(options: HarnessOptions = {}): Promise<string[]> {
	const h = await Harness.create(options);
	const calls = captureMainRequests(h);
	const packets: ControlPacket[] = [];
	const propose = h.movement.propose.bind(h.movement);
	h.movement.propose = (packet, signal) => {
		packets.push(packet);

		return propose(packet, signal);
	};

	await h.start();
	await h.run(30_000);
	const frames = packets.map((packet) => ({ packet, frame: h.store.read(packet.image).unwrap("frame") }));
	await h.finish();
	const ids = new Map<string, string>();
	const stable = (id: string): string => ids.get(id) ?? ids.set(id, `tool-${ids.size + 1}`).get(id) ?? id;
	const main = [];

	for (const call of calls) main.push(await anthropicBody({ ...call.context, messages: call.context.messages.map((message) => renamed(message, stable)) }, call.options));

	const movement = frames.flatMap(({ packet, frame }) => {
		const context = controlContext(packet, frame);

		return [JSON.stringify({ decider: deciderRequest(deciderModel(), context) }), JSON.stringify({ haiku: haikuRequest(haikuMockModel("http://claude.test"), context) })];
	});

	const careful = frames.flatMap(({ packet, frame }) => [SONNET_MEDIUM, HAIKU_MEDIUM].map((spec) => JSON.stringify({ careful: carefulRequest(spec, packet, frame) })));

	return [...main, ...movement, ...careful];
}

function renamed(message: Message, stable: (id: string) => string): Message {
	if (message.role === "toolResult") return { ...message, toolCallId: stable(message.toolCallId) };

	if (message.role !== "assistant") return message;

	return { ...message, content: message.content.map((block) => (block.type === "toolCall" ? { ...block, id: stable(block.id) } : block)) };
}

/** The body pi-ai's Anthropic adapter builds for this request through the Claude provider, on the model `modelId` or, by default, the provider's first. It is caught in `onPayload` and never sent. */
export async function anthropicBody(context: TranscriptContext, options: SimpleStreamOptions | undefined, modelId?: string): Promise<string> {
	const claude = claudeProvider({ baseUrl: "http://claude.test", apiKey: "not-a-key" });
	const model = modelId === undefined ? claude.getModels()[0] : claude.getModels().find((m) => m.id === modelId);
	let body = "";

	if (model === undefined) throw new Error(`the Claude provider lists no model ${modelId ?? ""}`);
	await claude
		.streamSimple(model, context, {
			reasoning: options?.reasoning,
			maxTokens: options?.maxTokens,
			sessionId: "fixed-session",
			apiKey: "not-a-key",
			onPayload: (payload) => {
				body = JSON.stringify({ main: payload });
				throw new Error("stop before sending");
			},
		})
		.result();

	if (body === "") throw new Error("the Anthropic adapter built no body");

	return body;
}
