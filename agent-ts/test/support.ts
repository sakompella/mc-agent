import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { Clock, Frame, Game } from "../src/bridge.ts";
import type { InputBody } from "../src/controls.ts";

export const T0 = 1_800_000_000_000;

/** Time that only moves when the loop sleeps or a test advances it. A sleep returns at once. */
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

/** Time that only moves when the test says so. A sleep waits until `advance` reaches it, so a pulse stays in flight. */
export class HeldClock implements Clock {
	t = T0;
	private sleepers: { until: number; wake: () => void }[] = [];
	now = () => this.t;
	sleep = (ms: number) =>
		ms <= 0
			? Promise.resolve()
			: new Promise<void>((resolve) => {
					this.sleepers.push({ until: this.t + ms, wake: resolve });
				});
	advance(ms: number) {
		this.t += ms;
		const due = this.sleepers.filter((s) => s.until <= this.t);
		this.sleepers = this.sleepers.filter((s) => s.until > this.t);
		for (const s of due) s.wake();
	}
}

export const pngOf = (id: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, id & 0xff]);

/** A hidden client that serves a new frame each time the player acts. */
export class FakeGame implements Game {
	inputs: (InputBody | { release_all: true })[] = [];
	frameId = 1;
	ageMs = 20;
	failInput = false;
	/** How long a bare release takes, as when the bridge is slow while the episode ends. */
	releaseDelayMs = 0;
	constructor(private readonly clock: Clock) {}
	async newestFrame(): Promise<Frame> {
		return { id: this.frameId, png: pngOf(this.frameId), ageMsAtFetch: this.ageMs, fetchedAtMs: this.clock.now() };
	}
	async sendInput(body: InputBody | { release_all: true }): Promise<void> {
		if (this.failInput) throw new Error("bridge /input 500");
		if (this.releaseDelayMs > 0 && Object.keys(body).length === 1) await Bun.sleep(this.releaseDelayMs);
		this.inputs.push(body);
		this.frameId += 1;
	}
	/** Inputs that moved or turned the player, without the closing release. */
	get actions() {
		return this.inputs.filter((body) => Object.keys(body).length > 1);
	}
}

type Call = { name: "act" | "done"; args: Record<string, unknown> };
export type Turn = Call | { text: string } | { calls: Call[] };

export const act = (control: string, extra: Record<string, unknown> = {}): Call => ({ name: "act", args: { control, reason: "test", ...extra } });
export const forward = (ms: 250 | 500 | 1000 = 250) => act("forward", { duration_ms: ms });
export const done: Call = { name: "done", args: { reason: "there" } };

const answers = (messages: readonly Message[]) => messages.filter((m) => m.role === "assistant").length;

/**
 * A scripted model. It picks its turn from the transcript it is shown (the answers it gave so far), so it behaves the
 * same after a restart. `onRequest` sees each request, for checks on what was sent, and may wait to hold the model back.
 */
export function scriptedModel(turns: readonly Turn[], onRequest?: (context: TranscriptContext) => void | Promise<void>) {
	const faux = fauxProvider({ models: [{ id: "fake", reasoning: false, input: ["text", "image"] }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const respond = async (context: TranscriptContext) => {
		await onRequest?.(context);
		const turn = turns[Math.min(answers(context.messages), turns.length - 1)]!;
		if ("text" in turn) return fauxAssistantMessage([fauxText(turn.text)]);
		const calls = "calls" in turn ? turn.calls : [turn];
		return fauxAssistantMessage(
			calls.map((call, i) => fauxToolCall(call.name, call.args as never, { id: `call-${answers(context.messages)}-${i}` })),
			{ stopReason: "toolUse" },
		);
	};
	faux.setResponses(Array.from({ length: 400 }, () => respond));
	return { models, ref: { provider: faux.provider.id, modelId: "fake" } };
}

export const imagesIn = (messages: readonly Message[]): number =>
	messages.reduce((sum, m) => sum + (m.role === "assistant" || typeof m.content === "string" ? 0 : m.content.filter((b) => b.type === "image").length), 0);

/** The transcript as short lines, in order: `user: ...`, `call: act`, `result: ...`. Images show as `[img]`. */
export function describeTranscript(entries: readonly EntryRecord[]): string[] {
	return entries.flatMap((entry) =>
		(entry.model ?? []).filter((m) => (m.role as string) !== "system").map((m) => {
			if (m.role === "assistant") return `call: ${m.content.flatMap((b) => (b.type === "toolCall" ? [`${b.name}`] : b.type === "text" ? [b.text] : [])).join(" ")}`;
			const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
			const body = blocks.map((b) => (b.type === "text" ? b.text : "[img]")).join(" ");
			return `${m.role === "toolResult" ? "result" : "user"}: ${body}`;
		}),
	);
}

/** Polls in real time until `check` holds. Fails the test with `what` after `timeoutMs`. */
export async function until(what: string, check: () => boolean, timeoutMs = 10_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(5);
	}
}
