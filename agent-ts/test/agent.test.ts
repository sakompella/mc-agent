import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClassifierResult, Message } from "@earendil-works/pi-ai";
import { SUMMARY_MARK } from "../src/compaction.ts";
import { messageId, text } from "../src/ids.ts";
import { pixelAnalyzer } from "../src/live/pixels.ts";
import { classifierPolicy } from "../src/policy/classifier.ts";
import { haikuMockModel } from "../src/policy/haiku-mock.ts";
import type { BridgeInput } from "../src/port.ts";
import { Harness } from "../src/sim/harness.ts";
import { findEvaluatorLeaks } from "./leaks.ts";
import { pictures } from "./support.ts";

const open: Harness[] = [];

const make = async (options: Parameters<typeof Harness.create>[0] = {}): Promise<Harness> => {
	const h = await Harness.create(options);
	open.push(h);
	await h.start();

	return h;
};

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

const userTexts = (messages: readonly Message[]): string[] =>
	messages.flatMap((m) => (m.role === "user" ? [Array.isArray(m.content) ? m.content.map((b) => (b.type === "text" ? b.text : "")).join("\n") : m.content] : []));

const toolResults = (messages: readonly Message[], name: string): string[] =>
	messages.flatMap((m) => (m.role === "toolResult" && m.toolName === name ? [m.content.map((b) => (b.type === "text" ? b.text : "")).join("")] : []));

const lastRequest = (h: Harness): readonly Message[] => h.agent.requests.at(-1) ?? [];

describe("async tools", () => {
	test("move answers running at once, the controller walks, and the real result arrives later as an event", async () => {
		const h = await make();
		await h.run(30_000);
		const request = lastRequest(h);
		const first = toolResults(request, "move")[0] ?? "";
		expect(first).toStartWith("Running.");
		const events = userTexts(request);
		const startedAt = events.findIndex((e) => e.includes("session has started"));
		const handedBack = events.findIndex((e) => e.includes("handed back"));
		expect(startedAt).toBe(0);
		expect(handedBack).toBeGreaterThan(startedAt);
		expect(h.movement.calls).toBeGreaterThan(3);
		expect(h.world.travelled).toBeGreaterThan(5);
	});

	test("events are rich text: what changed, what the bridge applied, and the screen, with the newest picture", async () => {
		const h = await make();
		await h.run(40_000);
		const events = userTexts(lastRequest(h));
		const finished = events.find((e) => e.startsWith("Your action finished")) ?? "";
		expect(finished).toContain("applied by the bridge and ran for its whole time");
		expect(finished).toContain("This does not say you arrived");
		expect(finished).toContain("Screen: game");
		expect(finished).toMatch(/Health 20, hunger 20/);
		const handed = events.find((e) => e.includes("handed back")) ?? "";
		expect(handed).toContain("a tree is right in front of me");
		expect(pictures(lastRequest(h))).toBeGreaterThan(0);
		expect(finished).not.toMatch(/Executed|OK\./);
	});

	test("a game-touching action is refused with a reason the agent can use, and the others still work", async () => {
		const h = await make();
		await h.run(1000);
		const refused = await h.drive(h.runtime.direct({ kind: "tap", key: "respawn" }, "respawn"));
		expect(refused.isErr()).toBe(true);
		expect(refused.isErr() && refused.error.message).toContain("makes no sense on the screen that is open");
		const hold = await h.drive(h.runtime.direct({ kind: "hold-interaction", button: "attack", duration: 500, anchor: null }, "hit"));
		expect(hold.isOk()).toBe(true);
	});

	test("stop releases everything, clears the instruction and gives the input back", async () => {
		const h = await make();
		await h.run(4000);
		expect(h.runtime.state.control.instruction).not.toBeNull();
		await h.drive(h.runtime.stopMovement());
		expect(h.runtime.state.control.instruction).toBeNull();
		expect(h.runtime.state.control.owner).toBe("none");
		await h.run(600);
		expect(h.sim.heldKeys).toEqual([]);
	});
});

describe("late replies", () => {
	test("a movement reply that comes back after a death is refused and no movement is applied until a new instruction", async () => {
		const h = await make({ movementLatencyMs: () => 2500, world: [{ at: 5000, kind: "die" }] });
		await h.run(30_000);
		const journal = await h.runtime.controller.journal();
		const death = journal.findIndex((e) => e.kind === "visual" && e.signal.kind === "death");
		expect(death).toBeGreaterThan(0);
		const next = journal.findIndex((e, i) => i > death && e.kind === "instruction" && e.instruction !== null);
		expect(next).toBeGreaterThan(death);
		const between = journal.slice(death, next);
		expect(between.some((e) => e.kind === "decision-returned")).toBe(true);
		expect(between.some((e) => e.kind === "action" && e.state.kind === "running" && e.state.action.path === "movement")).toBe(false);
	});
});

describe("blocking tools and the owner", () => {
	test("notes are kept as written, recall searches only what the agent saw, and say records claims", async () => {
		const h = await make();
		await h.run(60_000);
		expect(h.runtime.state.notes.text).toContain("Job");
		const recalled = await h.drive(h.runtime.recall("job wood", 5));
		expect(recalled.isOk() && recalled.value).toMatch(/Job \d+ done|notes became/);
		expect(h.claims.length).toBeGreaterThan(0);
		const checks = h.runtime.notices.filter((n) => n.notice.text.startsWith("You claimed:"));
		expect(checks.length).toBeGreaterThanOrEqual(h.claims.length);
		expect(checks.every((n) => n.notice.frame)).toBe(true);
		expect(toolResults(lastRequest(h), "say").some((r) => r.startsWith("Not sent yet"))).toBe(true);
		const everything = JSON.stringify([h.agent.requests.at(-1), recalled.isOk() ? recalled.value : ""]);
		expect(findEvaluatorLeaks(everything, ["forest", "4242001", "world-digest-canary", "123.5", "-77.25"])).toEqual([]);
	});

	test("the HUD the session reports follows the screen between signals: health that rises reaches it within about a second", async () => {
		const h = await make();
		await h.run(2000);
		h.world.health = 14;
		await h.run(1500, 100);
		expect(h.runtime.state.screen.hud?.health).toBe(14);
		h.world.health = 18;
		await h.run(1500, 100);
		expect(h.runtime.state.screen.hud?.health).toBe(18);
		const refreshes = (await h.runtime.controller.journal()).filter((e) => e.kind === "screen");
		expect(refreshes.length).toBeGreaterThanOrEqual(1);
		expect(refreshes.length).toBeLessThanOrEqual(4);
	});

	test("an objective sent before the start is in the first turn, with the first picture", async () => {
		const h = await Harness.create();
		open.push(h);
		await h.runtime.send({ kind: "message", id: messageId("objective"), text: text("walk to the gold block", 500) });
		await h.start();
		await h.run(3000);
		const first = h.agent.requests[0] ?? [];
		expect(userTexts(first)).toHaveLength(1);
		expect(userTexts(first)[0]).toContain('The owner wrote (objective): "walk to the gold block"');
		expect(pictures(first)).toBe(1);
	});

	test("an owner message interrupts a turn in progress, the agent answers, and it counts as handled", async () => {
		const h = await make();
		await h.run(5000);
		const id = await h.owner("please follow me for a while");
		await h.run(8000);
		expect(h.said.some((s) => s.includes("On my way"))).toBe(true);
		expect(h.runtime.state.inbox.map((m) => m.id)).not.toContain(id);
		const urgent = h.runtime.notices.filter((n) => n.notice.urgent && n.notice.text.includes("please follow me"));
		expect(urgent).toHaveLength(1);
	});

	test("a message the agent leaves alone stays unhandled and is reminded, word for word", async () => {
		const h = await make({ leaveUnhandled: "KEEP", reduce: { reminderEvery: 6 } });
		await h.run(2000);
		await h.owner("KEEP the red door closed, please");
		await h.run(90_000);
		expect(h.runtime.state.inbox.map((m) => String(m.text))).toContain("KEEP the red door closed, please");
		const reminders = userTexts(lastRequest(h)).filter((e) => e.startsWith("A reminder"));
		expect(reminders.length).toBeGreaterThanOrEqual(2);

		for (const r of reminders) expect(r).toContain("KEEP the red door closed, please");
	});

	test("a reminder comes every N turns and ordinary turns add no notes text", async () => {
		const h = await make({ leaveUnhandled: "KEEP", reduce: { reminderEvery: 4 } });
		await h.owner("KEEP the red door closed, please");
		await h.run(120_000);
		const events = userTexts(lastRequest(h));
		const reminders = events.filter((e) => e.startsWith("A reminder"));
		expect(reminders.length).toBeGreaterThanOrEqual(3);
		const notes = h.runtime.state.notes.text ?? "";
		expect(notes).not.toBe("");
		const plain = events.filter((e) => !e.startsWith("A reminder") && !e.startsWith(SUMMARY_MARK));
		expect(plain.some((e) => e.includes(notes))).toBe(false);
	});
});

describe("the GUI controller", () => {
	test("a menu hands the input to it, movement pauses, and its outcome comes back as an event", async () => {
		const h = await make({ inventoryEvery: 1 });
		await h.run(40_000);
		expect(h.gui.calls).toBeGreaterThan(0);
		const events = h.agent.seen.map((s) => s.text);
		expect(events.some((e) => e.includes("The screen is now inventory"))).toBe(true);
		expect(events.some((e) => e.includes("The screen is back to the game.") && e.includes("The GUI controller did"))).toBe(true);
		const opened = h.world.taps.filter((t) => t === "inventory").length;
		const closed = h.world.taps.filter((t) => t === "close_screen").length;
		expect(closed).toBeGreaterThanOrEqual(1);
		expect(opened).toBeGreaterThanOrEqual(closed);
		expect(h.runtime.state.screen.kind).toBe("game");
	});
});

/** A real screenshot of lava straight ahead. */
const LAVA_AHEAD = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "frame.png")));

describe("no rule names a scene (ADR-0022)", () => {
	test("a forward move chosen with lava straight ahead goes out to the bridge as a forward hold, not a stop", async () => {
		const h = await make({ sim: { framePng: LAVA_AHEAD }, analyzer: pixelAnalyzer() });
		const readFrame = (image: Parameters<typeof h.store.read>[0]) => h.store.read(image).unwrapOr(new Uint8Array());

		const forwardShort: ClassifierResult = { api: "x", provider: "x", model: "x", stopReason: "stop", timestamp: 0, answers: { action: { type: "choice", choice: "forward-short", probabilities: { "forward-short": 0.9 }, confidence: 0.9 } } };
		const models = { classify: async () => forwardShort };

		const policy = classifierPolicy({ models, model: haikuMockModel(), readFrame });
		h.movement.propose = (packet, signal) => policy.propose(packet, signal);
		const sent: BridgeInput[] = [];
		const submit = h.sim.submit.bind(h.sim);
		h.sim.submit = (command) => {
			sent.push(command.input);

			return submit(command);
		};

		await h.run(20_000);
		const holds = sent.flatMap((input) => (input.kind === "hold" ? [input.keys] : []));
		expect(holds.length).toBeGreaterThan(0);

		for (const keys of holds) expect(keys).toEqual(["forward"]);
		expect(h.world.travelled).toBeGreaterThan(0);
	});
});
