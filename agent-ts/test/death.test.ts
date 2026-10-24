import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Result } from "better-result";
import { FrameStore } from "../src/frames.ts";
import { bootId } from "../../sandbox/src/bridge/ids.ts";
import { FrameHub, type FrameAnalyzer } from "../src/observation.ts";
import type { BridgeFrame } from "../../sandbox/src/bridge/port.ts";
import { FULL_HUD, initialScreen, type ScreenState } from "../../sandbox/src/bridge/screen.ts";
import { arrival } from "./support.ts";

const analyzer: FrameAnalyzer = { features: () => ({ scene: 1, signature: 1, tracking: false }) };

const alive = (health = 20): ScreenState => ({ ...initialScreen(), hud: { ...FULL_HUD, health } });

const deathScreen = (): ScreenState => ({ ...initialScreen(), kind: "death", title: "You died!", hud: { ...FULL_HUD, health: 0 } });

const FRAME_MS = 100;

/** A hub fed one frame at a time, as the runtime feeds it, with the chat arrivals the runtime hands it. */
class Rig {
	private now = 0;
	private seq = 0;
	private screen: ScreenState = alive();
	private chatSeq = 0;
	readonly hub: FrameHub;
	readonly signals: string[] = [];

	constructor() {
		const port = {
			newestFrame: async () => {
				const frame: BridgeFrame = { ref: { boot: bootId("b"), seq: this.seq }, screenId: 1, png: new Uint8Array([this.seq % 256, this.seq >> 8]), ageMsAtFetch: 0, capturedAtUtc: "2026-10-16T00:00:00Z", screen: this.screen, heightGrid: null, crosshair: null, entities: null };

				return Result.ok(frame);
			},
		};

		this.hub = new FrameHub(port, analyzer, new FrameStore(), { now: () => this.now, sleep: async () => undefined }, bootId("hub"));
		this.hub.subscribe((event) => {
			if (event.kind === "frame") for (const signal of event.frame.observation.signals) if (signal.kind === "death") this.signals.push(signal.seen);
		});
	}

	/** The next frame shows `screen`, `afterMs` later. */
	async frame(screen: ScreenState, afterMs = FRAME_MS): Promise<void> {
		this.now += afterMs;
		this.seq += 1;
		this.screen = screen;
		await this.hub.pollOnce();
	}

	chat(body: string, sender: string | null): void {
		this.chatSeq += 1;
		this.hub.chatArrived(arrival(this.chatSeq, body, sender));
	}
}

const started = async (): Promise<Rig> => {
	const rig = new Rig();
	await rig.frame(alive());

	return rig;
};

describe("the death signal", () => {
	test("a system death message and the death screen of the same death give one signal, whichever comes first and however many frames lie between", () =>
		hegel.testAsync(async (tc) => {
			const rig = await started();
			const chatFirst = tc.draw(gs.booleans());
			const between = tc.draw(gs.integers({ minValue: 0, maxValue: 8 }));
			const victim = tc.draw(gs.text({ minSize: 1, maxSize: 12 }));

			if (chatFirst) rig.chat(`${victim} was slain by Zombie`, null);
			await rig.frame(chatFirst ? alive() : deathScreen());

			for (let i = 0; i < between; i++) await rig.frame(chatFirst ? alive() : deathScreen());

			if (!chatFirst) rig.chat(`${victim} was slain by Zombie`, null);
			await rig.frame(deathScreen());
			await rig.frame(alive());

			expect(rig.signals).toHaveLength(1);
		}),
	);

	test("a death message with no death screen, as with an immediate respawn, is a signal, and a second death after being alive again is another", async () => {
		const rig = await started();
		rig.chat("lamo fell from a high place", null);
		await rig.frame(alive());
		expect(rig.signals).toHaveLength(1);
		expect(rig.signals[0]).toContain("fell from a high place");

		for (let i = 0; i < 40; i++) await rig.frame(alive());
		rig.chat("lamo was slain by Zombie", null);
		await rig.frame(alive());
		expect(rig.signals).toHaveLength(2);
	});

	test("a player's message never is one, whatever the words and whoever sends it", () =>
		hegel.testAsync(async (tc) => {
			const rig = await started();
			const sender = tc.draw(gs.text({ minSize: 1, maxSize: 16 }));
			rig.chat("it was slain by Zombie, honestly, I died", sender);
			await rig.frame(alive());
			await rig.frame(alive());

			expect(rig.signals).toEqual([]);
		}),
	);
});
