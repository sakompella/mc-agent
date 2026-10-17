import { afterEach, describe, expect, test } from "bun:test";
import { degrees } from "../src/domain.ts";
import { text } from "../src/ids.ts";
import type { PolicyResult } from "../src/policy/policy.ts";
import { Harness, type HarnessOptions } from "../src/sim/harness.ts";
import { move } from "./support.ts";

const open: Harness[] = [];

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

const driveForward: PolicyResult = { kind: "act", proposal: { intent: { kind: "drive", direction: "forward", gait: "walk", jump: false }, stopWhen: [], reason: text("forward-medium", 60) }, confidence: 0.9, usage: null };

const stepForward: PolicyResult = { kind: "act", proposal: move("forward", 500), confidence: 0.9, usage: null };

/** A simulated run whose mind gives one instruction and then only reads, so the instruction stands while the test acts for the mind. */
async function session(options: HarnessOptions): Promise<Harness> {
	const h = await Harness.create(options);
	open.push(h);
	await h.start();

	for (let i = 0; i < 200 && h.runtime.state.control.instruction === null; i++) await h.run(50, 50);
	h.agent.passive = true;

	return h;
}

const MODES = ["cruise", "careful"] as const;

const world = (actionMode: (typeof MODES)[number]): HarnessOptions => ({ actionMode, instinctScript: () => driveForward, movementScript: () => stepForward, instinctLatencyMs: () => 300, movementLatencyMs: () => 300 });

/** The packets the instruction's controller was asked about, in the mode's own policy. */
const packetsOf = (h: Harness, actionMode: (typeof MODES)[number]) => (actionMode === "cruise" ? h.instinct : h.movement).packets;

describe("the controller hears of the mind's direct actions", () => {
	for (const actionMode of MODES) {
		test(`in ${actionMode} the next packet after a direct look carries it once with its outcome, the one after does not, and the instruction keeps running`, async () => {
			const h = await session(world(actionMode));
			await h.run(2000, 50);
			const instruction = h.runtime.state.control.instruction!;
			const before = packetsOf(h, actionMode).length;
			const sent = await h.drive(h.runtime.direct({ kind: "look", yaw: degrees(30), pitch: degrees(0), overMs: 0 }, "look"));
			expect(sent.isOk()).toBe(true);
			await h.run(4000, 50);
			const after = packetsOf(h, actionMode).slice(before);
			const told = after.filter((p) => p.mindActions.length > 0);
			expect(told).toHaveLength(1);
			expect(told[0]?.mindActions).toHaveLength(1);
			expect(told[0]?.mindActions[0]).toContain("turn the camera 30 degrees");
			expect(told[0]?.mindActions[0]).toContain("ran for its whole time");
			expect(after.indexOf(told[0]!)).toBeLessThan(after.length - 1);
			expect(h.runtime.state.control.instruction?.revision).toBe(instruction.revision);
			expect(h.runtime.state.control.instruction?.pendingMindActions).toEqual([]);
		}, 60_000);
	}

	test("two direct actions while a request is out are both told in the next request, in the order they ended, and then never again", async () => {
		const h = await session({ ...world("careful"), movementLatencyMs: () => 4000 });

		for (let i = 0; i < 200 && h.runtime.state.inflight.movement === null; i++) await h.run(50, 50);
		const before = h.movement.packets.length;
		await h.drive(h.runtime.direct({ kind: "look", yaw: degrees(-20), pitch: degrees(0), overMs: 0 }, "look"));
		await h.run(600, 50);
		await h.drive(h.runtime.direct({ kind: "tap", key: "hotbar-2" }, "hotbar-2"));
		await h.run(12_000, 50);
		const after = h.movement.packets.slice(before);
		const told = after.filter((p) => p.mindActions.length > 0);
		expect(told).toHaveLength(1);
		expect(told[0]?.mindActions.map((line) => (line.includes("camera") ? "look" : line.includes("hotbar-2") ? "press" : "other"))).toEqual(["look", "press"]);
		expect(after.indexOf(told[0]!)).toBeLessThan(after.length - 1);
	}, 60_000);
});
