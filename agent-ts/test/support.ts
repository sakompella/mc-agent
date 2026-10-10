import { join } from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { Clock, Frame, Game } from "../src/bridge.ts";
import type { InputBody } from "../src/controls.ts";
import type { Brain, ModelRequest } from "../src/model.ts";
import { loadPrompts } from "../src/prompt.ts";

export const T0 = 1_800_000_000_000;

/** Time that only moves when the loop sleeps or a test advances it. A sleep returns at once. */
export class ManualClock implements Clock {
	t = T0;
	now = () => this.t;
	/** Moves time and yields to timers, so a loop that waits for something that never comes cannot starve the test timeout. */
	sleep = async (ms: number) => {
		this.t += ms;
		await Bun.sleep(0);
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
	/** Like the real bridge, which renders all the time: every frame fetched has a new id. */
	animated = false;
	/** How long a bare release takes, as when the bridge is slow while the episode ends. */
	releaseDelayMs = 0;
	constructor(private readonly clock: Clock) {}
	async newestFrame(): Promise<Frame> {
		if (this.animated) this.frameId += 1;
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

/** The system text of v0.1, copied from `SYSTEM` in v0.1's `agent/sonnet.py`. The harness reads whatever prompts directory it is given. */
export const FIXTURE_PROMPTS = loadPrompts(join(import.meta.dir, "fixtures", "prompts"));

export const reply = (control: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ control, reason: "test", ...extra });
export const forward = (ms: 250 | 500 | 1000 = 250) => reply("forward", { duration_ms: ms });
export const turn = (deg: 15 | 45 | 90, side: "left" | "right" = "left") => reply(`turn_${side}`, { turn_deg: deg });
export const done = reply("done");

export const USAGE: JsonObject = { input_tokens: 2, output_tokens: 300, output_tokens_details: { thinking_tokens: 245 } };

/**
 * A scripted model. Call n answers `replies[n]` (the last one repeats). `onRequest` sees each request before it answers,
 * for checks on what was sent, and may wait to hold the answer back.
 */
export function scriptedBrain(replies: readonly string[], onRequest?: (request: ModelRequest, call: number) => void | Promise<void>) {
	const requests: ModelRequest[] = [];
	const brain: Brain = async (request) => {
		const call = requests.length;
		requests.push(request);
		await onRequest?.(request, call);
		return { text: replies[Math.min(call, replies.length - 1)]!, usage: USAGE };
	};
	return { brain, requests };
}

/** The text of the user turn of a request, and its image data, as the model sees them. */
export const userText = (request: ModelRequest): string => {
	const block = request.messages[0]!.content.find((b) => b.type === "text");
	return block?.type === "text" ? block.text : "";
};

/** Polls in real time until `check` holds. Fails the test with `what` after `timeoutMs`. */
export async function until(what: string, check: () => boolean, timeoutMs = 10_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(5);
	}
}
