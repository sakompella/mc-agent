import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import type { Clock, Frame, Game } from "../src/bridge.ts";
import type { InputBody } from "../src/controls.ts";

export const T0 = 1_800_000_000_000;

/** Time that only moves when the loop sleeps or a test advances it. */
export class ManualClock implements Clock {
	t = T0;
	now = () => this.t;
	sleep = async (ms: number) => {
		this.t += ms;
	};
	advance(ms: number) {
		this.t += ms;
	}
}

export const pngOf = (id: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, id & 0xff]);

/** A hidden client that serves a new frame each time the player acts. */
export class FakeGame implements Game {
	inputs: (InputBody | { release_all: true })[] = [];
	frameId = 1;
	ageMs = 20;
	failInput = false;
	constructor(private readonly clock: Clock) {}
	async newestFrame(): Promise<Frame> {
		return { id: this.frameId, png: pngOf(this.frameId), ageMsAtFetch: this.ageMs, fetchedAtMs: this.clock.now() };
	}
	async sendInput(body: InputBody | { release_all: true }): Promise<void> {
		if (this.failInput) throw new Error("bridge /input 500");
		this.inputs.push(body);
		this.frameId += 1;
	}
	/** Inputs that moved or turned the player, without the closing release. */
	get actions() {
		return this.inputs.filter((body) => Object.keys(body).length > 1);
	}
}

export type Turn = { name: "act" | "done"; args: Record<string, unknown> } | { text: string };

export const act = (control: string, extra: Record<string, unknown> = {}): Turn => ({ name: "act", args: { control, reason: "test", ...extra } });
export const forward = (ms: 250 | 500 | 1000 = 250) => act("forward", { duration_ms: ms });
export const done: Turn = { name: "done", args: { reason: "there" } };

const toolResults = (messages: readonly Message[]) => messages.filter((m) => m.role === "toolResult").length;
const nudges = (messages: readonly Message[]) => messages.filter((m) => m.role === "user").length - 1;

/**
 * A scripted model. It picks its turn from the transcript it is shown (tool results plus nudges so far), so it
 * behaves the same after a restart. `onRequest` sees each request, for checks on what was sent.
 */
export function scriptedModel(turns: readonly Turn[], onRequest?: (context: TranscriptContext) => void) {
	const faux = fauxProvider({ models: [{ id: "fake", reasoning: false, input: ["text", "image"] }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const respond = (context: TranscriptContext) => {
		onRequest?.(context);
		const index = toolResults(context.messages) + nudges(context.messages);
		const turn = turns[Math.min(index, turns.length - 1)]!;
		if ("text" in turn) return fauxAssistantMessage([fauxText(turn.text)]);
		return fauxAssistantMessage([fauxToolCall(turn.name, turn.args as never)], { stopReason: "toolUse" });
	};
	faux.setResponses(Array.from({ length: 400 }, () => respond));
	return { models, ref: { provider: faux.provider.id, modelId: "fake" } };
}

export const imagesIn = (messages: readonly Message[]): number =>
	messages.reduce((sum, m) => sum + (m.role === "assistant" || typeof m.content === "string" ? 0 : m.content.filter((b) => b.type === "image").length), 0);
