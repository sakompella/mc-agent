import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import { pictureShowsInputs } from "../src/admit.ts";
import { agentTools, type ToolHost } from "../src/agent-tools.ts";
import { CAREFUL_LAYERS, CRUISE_LAYERS, describeActionMode } from "../src/describe.ts";
import type { ActionProposal } from "../../sandbox/src/bridge/domain.ts";
import { degrees } from "../../sandbox/src/bridge/domain.ts";
import { bridgeInstant, commandId, instant } from "../../sandbox/src/bridge/ids.ts";
import { initialSession, reduce, replay } from "../src/reduce.ts";
import { checkBridgeLog } from "../../sandbox/test/sim/game-sim.ts";
import { Harness, type HarnessOptions, SESSION_ID, SIM_PROFILE } from "../src/sim/harness.ts";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type ActionMode, type Direction, isReview, type SessionEvent, worldPathOf } from "../../sandbox/src/bridge/domain.ts";
import { text } from "../../sandbox/src/bridge/ids.ts";
import { type ControlPacket, DecisionError, type InstinctResult, type PolicyResult } from "../src/policy/policy.ts";
import { move, Rig, SESSION, profile, t } from "./support.ts";

const open: Harness[] = [];

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

const driveTo = (direction: Direction = "forward"): InstinctResult => ({ kind: "act", proposal: { intent: { kind: "drive", direction, gait: "walk", jump: false }, stopWhen: [], reason: text("forward-medium", 60) }, confidence: 0.9, usage: null });

const stepTo = (direction: Direction = "forward"): InstinctResult => ({ kind: "act", proposal: move(direction, 500), confidence: 0.9, usage: null });

/** The keys the bridge holds, so a test can wait for a hold to run. */
async function untilHeld(h: Harness, ms = 5000): Promise<void> {
	for (let waited = 0; waited < ms && h.sim.heldKeys.length === 0; waited += 20) await h.run(20, 20);
	expect(h.sim.heldKeys.length).toBeGreaterThan(0);
}

/** Runs until the session's input owner is `owner`, at most `ms`. */
async function untilOwner(h: Harness, owner: "none" | "movement" | "gui", ms = 6000): Promise<void> {
	for (let waited = 0; waited < ms && h.runtime.state.control.owner !== owner; waited += 20) await h.run(20, 20);
	expect(h.runtime.state.control.owner).toBe(owner);
}

const failure = () => new DecisionError({ why: "transport", message: "the service is down" });

/** A simulated run whose main model gives one instruction and then only reads, so the instruction stands while the test acts for the mind. */
async function session(options: HarnessOptions): Promise<Harness> {
	const h = await Harness.create(options);
	open.push(h);
	await h.start();

	for (let i = 0; i < 200 && h.runtime.state.control.instruction === null; i++) await h.run(50, 50);
	h.agent.passive = true;

	return h;
}

const driveForward: ActionProposal = { intent: { kind: "drive", direction: "forward", gait: "walk", jump: false }, stopWhen: [], reason: t("forward-medium") };

const stepForward: ActionProposal = { intent: { kind: "move", direction: "forward", gait: "walk", jump: false, duration: 1000 }, stopWhen: [], reason: t("go") };

const look: ActionProposal = { intent: { kind: "look", yaw: degrees(15), pitch: degrees(0), overMs: 0 }, stopWhen: [], reason: t("turn") };

const WHY = t("the way ahead is crowded");

/** Applies the newest proposed action of a slot, as the bridge would report it. */
const apply = (rig: Rig, slot: "hold" | "pulse"): void => {
	const held = rig.state.control[slot];

	if (held?.kind !== "proposed") throw new Error(`the ${slot} should be proposed`);
	rig.send({ kind: "action", action: held.action.id, state: { kind: "running", action: held.action, command: commandId(`c-${held.action.id}`), appliedAt: bridgeInstant(1), appliedLocal: instant(rig.t) } });
};

/** A run in `mode` with an instruction standing and its controller's first answer applied, so a hold is running. */
function moving(mode: ActionMode): Rig {
	const rig = new Rig().boot(undefined, "", mode).instruct();
	rig.returned(rig.start(mode === "cruise" ? "instinct" : "movement"), mode === "cruise" ? driveForward : stepForward);
	apply(rig, "hold");
	rig.advance(200);

	return rig;
}

const refusals = (rig: Rig) => rig.effects.flatMap((e) => (e.kind === "refused" ? [{ path: e.path, reason: e.reason }] : []));

describe("the mind's switch", () => {
	for (const [from, to] of [["cruise", "careful"], ["careful", "cruise"]] as const) {
		test(`from ${from} to ${to} while moving: the running input is revoked as a new instruction revokes it, and the instruction stands whole`, () => {
			const rig = moving(from);
			const before = rig.state;
			rig.effects.length = 0;
			rig.send({ kind: "switch", mode: to });
			const { control } = rig.state;
			expect(control.actionMode).toBe(to);
			expect(control.fence).toBeGreaterThan(before.control.fence);
			expect(control.instruction).toEqual(before.control.instruction);
			expect(control.owner).toBe("movement");
			expect(control.hold).toMatchObject({ kind: "terminal", outcome: { kind: "cancelled", reason: "mode" } });
			expect(rig.effects.filter((e) => e.kind === "revoke")).toEqual([{ kind: "revoke", fence: control.fence, reason: "mode" }]);
			expect(rig.state.safetyRevision).toBe(before.safetyRevision);
		});
	}

	test("both slots end: a look running beside the drive is cancelled with it", () => {
		const rig = moving("cruise");
		rig.returned(rig.start("instinct"), look);
		apply(rig, "pulse");
		rig.send({ kind: "switch", mode: "careful" });
		expect(rig.state.control.pulse).toMatchObject({ kind: "terminal", outcome: { kind: "cancelled", reason: "mode" } });
		expect(rig.state.control.hold).toMatchObject({ kind: "terminal", outcome: { kind: "cancelled", reason: "mode" } });
	});

	test("pending news stays on the instruction", () => {
		const rig = moving("cruise");
		rig.signal({ kind: "damage", from: 20, to: 18 });
		const direct = { kind: "direct", observation: rig.observation(), proposal: look } as const;
		rig.send(direct);
		const { instruction } = rig.state.control;
		expect(instruction?.pendingDamage).not.toBeNull();
		rig.send({ kind: "switch", mode: "careful" });
		expect(rig.state.control.instruction).toEqual(instruction);
	});

	test("a switch to the mode already in force changes nothing", () => {
		for (const mode of ["cruise", "careful"] as const) {
			const rig = moving(mode);
			const before = rig.state;
			rig.effects.length = 0;
			rig.send({ kind: "switch", mode });
			expect({ ...rig.state, cursor: before.cursor }).toEqual(before);
			expect(rig.effects).toEqual([]);
		}
	});

	test("with no instruction a switch sets the mode and leaves the mind's own input running", () => {
		const rig = new Rig().boot(undefined, "", "cruise");
		rig.send({ kind: "direct", observation: rig.observation(), proposal: { intent: { kind: "hold-interaction", button: "use", duration: 2000, anchor: null }, stopWhen: [], reason: t("hold use") } });
		const before = rig.state.control;
		rig.effects.length = 0;
		rig.send({ kind: "switch", mode: "careful" });
		expect(rig.state.control).toEqual({ ...before, actionMode: "careful" });
		expect(rig.effects.some((e) => e.kind === "revoke")).toBe(false);
	});

	test("a request started before the switch is refused when it returns, by the moved fence, whichever path it was", () => {
		for (const [from, to] of [["cruise", "careful"], ["careful", "cruise"]] as const) {
			const rig = new Rig().boot(undefined, "", from).instruct();
			const path = from === "cruise" ? "instinct" : "movement";
			const started = rig.start(path);
			rig.send({ kind: "switch", mode: to });
			rig.effects.length = 0;
			rig.returned(started, from === "cruise" ? driveForward : stepForward);
			expect(refusals(rig)).toEqual([{ path, reason: "stale-basis" }]);
			expect(rig.effects.some((e) => e.kind === "start-action")).toBe(false);
			expect(rig.state.inflight[path]).toBeNull();
		}
	});

	test("a switch back to the first mode does not make a request of the first stay current", () => {
		const rig = new Rig().boot(undefined, "", "cruise").instruct();
		const started = rig.start("instinct");
		rig.send({ kind: "switch", mode: "careful" });
		rig.send({ kind: "switch", mode: "cruise" });
		rig.effects.length = 0;
		rig.returned(started, driveForward);
		expect(refusals(rig)).toEqual([{ path: "instinct", reason: "stale-basis" }]);
	});

	test("the failure streak of the old mode's path does not carry over: the new path's first failures start from none", () => {
		const rig = moving("cruise");

		for (let i = 0; i < 2; i++) rig.send({ kind: "decision-failed", decision: rig.start("instinct").decision, path: "instinct", why: "transport", detail: null });
		expect(rig.state.failures.calls).toBe(2);
		rig.send({ kind: "switch", mode: "careful" });
		expect(rig.state.failures).toEqual({ calls: 0, reported: false });
		rig.send({ kind: "decision-failed", decision: rig.start("movement").decision, path: "movement", why: "transport", detail: null });
		expect(rig.state.control.instruction).not.toBeNull();
	});

	test("the switch asks the shell to abort the world's calls as a cost hint, never the GUI controller's", () => {
		const rig = moving("cruise");
		rig.effects.length = 0;
		rig.send({ kind: "switch", mode: "careful" });
		expect(rig.effects.filter((e) => e.kind === "abort-decisions")).toEqual([{ kind: "abort-decisions", why: "mode" }]);
	});

	test("while the GUI controller owns the input a switch only sets the mode; when the game screen returns the new mode's path follows the instruction", () => {
		const rig = new Rig().boot(undefined, "", "cruise").instruct();
		rig.signal({ kind: "screen", value: "inventory" }, { ...rig.state.screen, kind: "inventory" });
		expect(rig.state.control.owner).toBe("gui");
		const fence = rig.state.control.fence;
		rig.effects.length = 0;
		rig.send({ kind: "switch", mode: "careful" });
		expect(rig.state.control).toMatchObject({ actionMode: "careful", owner: "gui", fence });
		expect(rig.effects.some((e) => e.kind === "revoke")).toBe(false);
		rig.signal({ kind: "screen", value: "game" }, { ...rig.state.screen, kind: "game" });
		expect(rig.state.control.owner).toBe("movement");
		rig.effects.length = 0;
		rig.returned(rig.start("movement"), stepForward);
		expect(rig.effects.some((e) => e.kind === "start-action")).toBe(true);
	});

	test("the switch is in the journal and a replay of it gives the same session, so a restart keeps it", () => {
		const rig = moving("cruise");
		rig.send({ kind: "switch", mode: "careful" });
		const replayed = replay(initialSession(SESSION, profile), rig.journal);
		expect(replayed).toEqual(rig.state);
		expect(replayed.control.actionMode).toBe("careful");
	});
});

const noticeTexts = (rig: Rig): string[] => rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice.text] : []));

describe("movement's answer from careful", () => {
	test("a current cruise answer switches, revokes the input, tells the mind with the new mode line and why, and the instruction stands", () => {
		const rig = moving("careful");
		const started = rig.start("movement");
		const instruction = rig.state.control.instruction;
		rig.effects.length = 0;
		rig.send({ kind: "movement-switch", decision: started.decision, mode: "cruise", why: WHY });
		expect(rig.state.control.actionMode).toBe("cruise");
		expect(rig.state.control.instruction).toEqual(instruction);
		expect(rig.state.inflight.movement).toBeNull();
		expect(rig.effects.filter((e) => e.kind === "revoke")).toHaveLength(1);
		const [notice] = rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice] : []));
		expect(notice).toMatchObject({ urgent: false, frame: true });
		expect(notice?.text).toContain("Movement switched to cruise");
		expect(notice?.text).toContain(WHY);
		expect(notice?.text).toContain("stands");
		expect(notice?.text).toContain("Action mode: cruise");
		expect(refusals(rig)).toEqual([]);
	});

	test("it is refused when the mind set a new instruction, stopped, or switched since the request started, and nothing changes", () => {
		const changes: [string, (rig: Rig) => void][] = [
			["a new instruction", (rig) => rig.instruct("go left")],
			["a stop", (rig) => rig.send({ kind: "instruction", instruction: null, observation: null })],
			["the mind's own switch", (rig) => rig.send({ kind: "switch", mode: "cruise" })],
		];

		for (const [, change] of changes) {
			const rig = new Rig().boot().instruct();
			const started = rig.start("movement");
			change(rig);
			const before = rig.state.control;
			rig.effects.length = 0;
			rig.send({ kind: "movement-switch", decision: started.decision, mode: "cruise", why: WHY });
			expect(rig.state.control).toEqual(before);
			expect(refusals(rig).map((r) => r.path)).toEqual(["movement"]);
			expect(noticeTexts(rig)).toEqual([]);
			expect(rig.state.inflight.movement).toBeNull();
		}
	});
});

describe("movement's review in cruise", () => {
	test("its request has its own slot beside instinct's, and neither blocks the other's start", () => {
		const rig = new Rig().boot(undefined, "", "cruise").instruct();
		const review = rig.start("movement");
		const instinct = rig.start("instinct");
		expect(rig.state.inflight.review?.decision).toBe(review.decision);
		expect(rig.state.inflight.instinct?.decision).toBe(instinct.decision);
		expect(rig.state.inflight.movement).toBeNull();
	});

	test("it takes the damage since the last review once, and leaves instinct's pending damage as it was", () => {
		const rig = moving("cruise");
		rig.signal({ kind: "damage", from: 20, to: 18 });
		rig.signal({ kind: "damage", from: 18, to: 14 });
		expect(rig.state.control.instruction?.pendingReviewDamage).toEqual({ from: 20, to: 14 });
		const instinctWaits = rig.state.control.instruction?.pendingDamage;
		const review = rig.start("movement");
		expect(rig.state.control.instruction?.pendingReviewDamage).toBeNull();
		expect(rig.state.control.instruction?.pendingDamage).toEqual(instinctWaits);
		rig.send({ kind: "review-kept", decision: review.decision });
		rig.signal({ kind: "damage", from: 14, to: 12 });
		expect(rig.state.control.instruction?.pendingReviewDamage).toEqual({ from: 14, to: 12 });
	});

	test("damage taken in careful is not told to the first review after a switch to cruise", () => {
		const rig = moving("careful");
		rig.signal({ kind: "damage", from: 20, to: 14 });
		expect(rig.state.control.instruction?.pendingReviewDamage).toBeNull();
		expect(rig.state.control.instruction?.pendingDamage).toEqual({ from: 20, to: 14 });
		rig.send({ kind: "switch", mode: "cruise" });
		expect(rig.state.control.instruction?.pendingReviewDamage).toBeNull();
		rig.signal({ kind: "damage", from: 14, to: 12 });
		expect(rig.state.control.instruction?.pendingReviewDamage).toEqual({ from: 14, to: 12 });
	});

	test("for any run of damage, reviews and instinct requests, each review is told the damage since the one before, and every drop in exactly one", () => {
		hegel.test(
			(tc) => {
				const rig = moving("cruise");
				let health = 20;
				let waiting: { from: number; to: number } | undefined;
				const told: ({ from: number; to: number } | null)[] = [];
				const expected: ({ from: number; to: number } | null)[] = [];
				const ops = tc.draw(gs.arrays(gs.sampledFrom(["damage", "review", "instinct"] as const), { maxSize: 24 }));

				for (const op of ops) {
					rig.advance(100);

					if (op === "damage") {
						const to = Math.max(1, health - tc.draw(gs.integers({ minValue: 1, maxValue: 4 })));
						rig.signal({ kind: "damage", from: health, to });
						waiting = { from: waiting?.from ?? health, to };
						health = to;
					} else if (op === "review") {
						expected.push(waiting ?? null);
						waiting = undefined;
						told.push(rig.state.control.instruction?.pendingReviewDamage ?? null);
						rig.send({ kind: "review-kept", decision: rig.start("movement").decision });
					} else {
						const instinct = rig.start("instinct");
						rig.returned(instinct, driveForward);
					}
				}

				expect(told).toEqual(expected);
				expect(rig.state.control.instruction?.pendingReviewDamage ?? null).toEqual(waiting ?? null);
			},
			{ testCases: 100 },
		);
	});

	test("a current switch answer switches to careful, revokes the drive, and tells the mind", () => {
		const rig = moving("cruise");
		const started = rig.start("movement");
		rig.effects.length = 0;
		rig.send({ kind: "movement-switch", decision: started.decision, mode: "careful", why: WHY });
		expect(rig.state.control.actionMode).toBe("careful");
		expect(rig.state.control.hold).toMatchObject({ kind: "terminal", outcome: { kind: "cancelled", reason: "mode" } });
		expect(rig.state.inflight.review).toBeNull();
		expect(noticeTexts(rig).join("\n")).toContain("Movement switched to careful");
		expect(refusals(rig)).toEqual([]);
	});

	test("the mind wins: a review that started before the mind's switch, a new instruction or a stop is refused", () => {
		const changes: [string, (rig: Rig) => void][] = [
			["the mind's switch there and back", (rig) => (rig.send({ kind: "switch", mode: "careful" }), rig.send({ kind: "switch", mode: "cruise" }))],
			["a new instruction", (rig) => rig.instruct("go left")],
			["a stop", (rig) => rig.send({ kind: "instruction", instruction: null, observation: null })],
			["the screen changing", (rig) => rig.signal({ kind: "screen", value: "inventory" }, { ...rig.state.screen, kind: "inventory" })],
		];

		for (const [, change] of changes) {
			const rig = moving("cruise");
			const started = rig.start("movement");
			change(rig);
			const mode = rig.state.control.actionMode;
			rig.effects.length = 0;
			rig.send({ kind: "movement-switch", decision: started.decision, mode: "careful", why: WHY });
			expect(rig.state.control.actionMode).toBe(mode);
			expect(refusals(rig).map((r) => r.path)).toEqual(["movement"]);
			expect(rig.state.inflight.review).toBeNull();
		}
	});

	test("a switch answer of a request that started under careful is not a review's: it does not switch to careful while cruise runs", () => {
		const rig = new Rig().boot().instruct();
		const started = rig.start("movement");
		rig.send({ kind: "switch", mode: "cruise" });
		rig.effects.length = 0;
		rig.send({ kind: "movement-switch", decision: started.decision, mode: "careful", why: WHY });
		expect(rig.state.control.actionMode).toBe("cruise");
		expect(rig.state.inflight.movement).not.toBeNull();
	});

	test("a keep answer only frees the slot", () => {
		const rig = moving("cruise");
		const started = rig.start("movement");
		const before = rig.state.control;
		rig.effects.length = 0;
		rig.send({ kind: "review-kept", decision: started.decision });
		expect(rig.state.inflight.review).toBeNull();
		expect(rig.state.control).toEqual(before);
		expect(rig.effects).toEqual([]);
	});

	test("a failed review is recorded and changes nothing: no failure streak, no notice to the mind, no backoff state", () => {
		const rig = moving("cruise");

		for (let i = 0; i < 5; i++) {
			const started = rig.start("movement");
			rig.effects.length = 0;
			rig.send({ kind: "decision-failed", decision: started.decision, path: "review", why: "transport", detail: null });
			expect(rig.state.inflight.review).toBeNull();
			expect(noticeTexts(rig)).toEqual([]);
		}

		expect(rig.state.failures).toEqual({ calls: 0, reported: false });
		expect(rig.state.control.hold?.kind).toBe("running");
	});

	test("a review does not count as the careful path's own: a movement request started under careful keeps the movement slot", () => {
		const rig = new Rig().boot().instruct();
		rig.start("movement");
		expect(rig.state.inflight.movement).not.toBeNull();
		expect(rig.state.inflight.review).toBeNull();
	});
});

describe("the mind's mode tool", () => {
	const ok = async () => (await import("better-result")).Result.ok("");

	const host = (calls: string[]): ToolHost => ({ setInstruction: ok, stopMovement: ok, direct: ok, handOffToGui: ok, notes: ok, recall: ok, say: ok, reconsider: ok, switchMode: async (mode) => (calls.push(mode), (await import("better-result")).Result.ok(`now ${mode}`)) });

	test("it is an async tool that touches the game, takes cruise or careful, and nothing else", () => {
		const calls: string[] = [];
		const tool = agentTools(host(calls)).find((candidate) => candidate.name === "mode");
		expect(tool).toMatchObject({ kind: "async", touchesGame: true });
		expect(Value.Check(tool!.parameters, { mode: "careful" })).toBe(true);
		expect(Value.Check(tool!.parameters, { mode: "cruise" })).toBe(true);
		expect(Value.Check(tool!.parameters, { mode: "fast" })).toBe(false);
		expect(Value.Check(tool!.parameters, {})).toBe(false);
	});

	test("it calls the host with the mode asked for", async () => {
		const calls: string[] = [];
		const tool = agentTools(host(calls)).find((candidate) => candidate.name === "mode");

		if (tool?.kind !== "async") throw new Error("the mode tool should be async");
		await tool.start({ mode: "careful" });
		expect(calls).toEqual(["careful"]);
	});

	test("the move tool, the mode tool and the mode line say what each layer does in the same words", () => {
		const tools = agentTools(host([]));
		const move = tools.find((tool) => tool.name === "move")!;
		const mode = tools.find((tool) => tool.name === "mode")!;

		for (const description of [move.description, mode.description]) {
			expect(description).toContain(CRUISE_LAYERS);
			expect(description).toContain(CAREFUL_LAYERS);
		}

		expect(describeActionMode("cruise")).toEndWith(CRUISE_LAYERS);
		expect(describeActionMode("careful")).toEndWith(CAREFUL_LAYERS);
	});
});

describe("the mind's reply to a switch", () => {
	for (const [from, to] of [["cruise", "careful"], ["careful", "cruise"]] as const) {
		test(`from ${from} to ${to} it says the mode now in force and that the instruction stands; asking again says it was already in force and changes nothing`, async () => {
			const h = await session({ actionMode: from });
			const instruction = h.runtime.state.control.instruction!;
			const reply = (await h.drive(h.runtime.switchMode(to))).unwrap("switch");
			expect(reply).toContain(`Now in ${to}.`);
			expect(reply).toContain(`Your instruction "${instruction.text}" stands.`);
			expect(h.runtime.state.control.actionMode).toBe(to);
			expect(h.runtime.state.control.instruction).toEqual(instruction);
			const before = h.runtime.state;
			const again = (await h.drive(h.runtime.switchMode(to))).unwrap("again");
			expect(again).toContain(`Already in ${to}; nothing changed.`);
			expect(h.runtime.state.control).toEqual(before.control);
			const switches = (await h.runtime.controller.journal()).filter((e) => e.kind === "switch");
			expect(switches).toHaveLength(2);
		}, 60_000);
	}

	test("with no instruction it says so", async () => {
		const h = await Harness.create({ actionMode: "cruise" });
		open.push(h);
		h.agent.passive = true;
		await h.start();
		const reply = (await h.drive(h.runtime.switchMode("careful"))).unwrap("switch");
		expect(reply).toContain("You have no instruction");
	}, 60_000);
});

describe("movement switches from careful by its answer", () => {
	const cruiseAnswer = (why: string): PolicyResult => ({ kind: "switch", mode: "cruise", why: text(why, 120), usage: null });

	test("while moving, careful movement's cruise answer ends its move, tells the mind, and instinct drives next while movement stays out of cruise's way", async () => {
		const h = await session({ actionMode: "careful", movementScript: (_p, call) => (call < 2 ? stepTo("forward") : cruiseAnswer("the way ahead is open")), movementLatencyMs: () => 300, instinctScript: () => driveTo(), instinctLatencyMs: () => 300 });
		await untilHeld(h);

		for (let waited = 0; waited < 8000 && h.runtime.state.control.actionMode === "careful"; waited += 50) await h.run(50, 50);
		expect(h.runtime.state.control.actionMode).toBe("cruise");
		const switched = h.runtime.notices.find((n) => n.notice.text.startsWith("Movement switched to cruise"));
		expect(switched?.notice).toMatchObject({ urgent: false, frame: true });
		expect(switched?.notice.text).toContain("the way ahead is open");
		expect(switched?.notice.text).toContain(`Your instruction "${h.runtime.state.control.instruction!.text}" stands.`);
		expect(switched?.notice.text).toContain(describeActionMode("cruise"));
		const calls = h.movement.calls;
		await h.run(4000, 50);
		expect(h.instinct.calls).toBeGreaterThan(0);
		expect(h.sim.heldKeys).toEqual(["forward"]);
		const journal = await h.runtime.controller.journal();
		const driven = journal.flatMap((e) => (e.kind === "action" && e.state.kind === "running" && e.state.action.proposal.intent.kind === "drive" ? [e.state.action.path] : []));
		expect(driven).toContain("instinct");
		expect(h.movement.calls).toBe(calls);
		expect(h.errors).toEqual([]);
	}, 60_000);
});

/** The time of every review's start, and what was in flight beside it. */
function recordReviews(h: Harness): { at: number; instinctOut: boolean }[] {
	const started: { at: number; instinctOut: boolean }[] = [];
	const review = h.review.review.bind(h.review);
	h.review.review = (packet, signal) => {
		started.push({ at: h.clock.now(), instinctOut: h.runtime.state.inflight.instinct !== null });

		return review(packet, signal);
	};

	return started;
}

/** The time of every instinct call's start, and whether a review was in flight. */
function recordInstinct(h: Harness): { at: number; reviewOut: boolean }[] {
	const started: { at: number; reviewOut: boolean }[] = [];
	const propose = h.instinct.propose.bind(h.instinct);
	h.instinct.propose = (packet, signal) => {
		started.push({ at: h.clock.now(), reviewOut: h.runtime.state.inflight.review !== null });

		return propose(packet, signal);
	};

	return started;
}

const REVIEW_MS = 5000;

describe("movement's review while cruise drives", () => {
	const cruise = (over: HarnessOptions = {}): HarnessOptions => ({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: () => 300, reviewLatencyMs: () => 300, ...over });

	test("it starts at most once per interval, counted from the instruction's start, and from each review's start after that", async () => {
		const h = await session(cruise());
		const reviews = recordReviews(h);
		const { instruction } = h.runtime.state.control;
		await h.run(instruction!.validUntil - h.clock.now() - 200, 50);
		expect(reviews.length).toBeGreaterThanOrEqual(2);
		expect(reviews[0]!.at - instruction!.startedAt).toBeGreaterThanOrEqual(REVIEW_MS);
		expect(reviews[0]!.at - instruction!.startedAt).toBeLessThan(REVIEW_MS + 300);

		for (const [i, review] of reviews.slice(1).entries()) {
			expect(review.at - reviews[i]!.at).toBeGreaterThanOrEqual(REVIEW_MS);
			expect(review.at - reviews[i]!.at).toBeLessThan(REVIEW_MS + 300);
		}
	}, 60_000);

	test("it is counted from the switch to cruise when that is later than the instruction", async () => {
		const h = await session(cruise({ actionMode: "careful", movementScript: () => stepTo(), movementLatencyMs: () => 300 }));
		await h.run(8000, 50);
		const reviews = recordReviews(h);
		(await h.drive(h.runtime.switchMode("cruise"))).unwrap("switch");
		const switchedAt = h.clock.now();
		await h.run(REVIEW_MS - 400, 50);
		expect(reviews).toEqual([]);
		await h.run(1000, 50);
		expect(reviews).toHaveLength(1);
		expect(reviews[0]!.at - switchedAt).toBeGreaterThanOrEqual(REVIEW_MS - 100);
	}, 60_000);

	test("a review's request tells the damage since the last review once, and instinct's requests are told the same drops as before", async () => {
		const h = await session(cruise());
		await h.run(1500, 50);
		h.world.health = 14;
		await h.run(1500, 50);
		h.world.health = 10;
		await h.run(12_000, 50);
		const drops = (packets: readonly ControlPacket[]) => packets.flatMap((p) => (p.damage === null ? [] : [p.damage]));
		expect(h.review.packets.length).toBeGreaterThanOrEqual(2);
		expect(drops(h.review.packets)).toEqual([{ from: 20, to: 10 }]);
		expect(h.review.packets.findIndex((p) => p.damage !== null)).toBe(0);
		expect(drops(h.instinct.packets)).toEqual([
			{ from: 20, to: 14 },
			{ from: 14, to: 10 },
		]);
	}, 60_000);

	test("careful makes no review, and the GUI controller's screen makes none", async () => {
		const careful = await session(cruise({ actionMode: "careful", movementScript: () => stepTo() }));
		await careful.run(15_000, 50);
		expect(careful.review.calls).toBe(0);
		const gui = await session(cruise({ guiScript: () => ({ kind: "done", ok: true, outcome: text("left the screen as it is", 60), usage: null }) }));
		const reviews = recordReviews(gui);
		gui.world.screen = "inventory";
		await gui.run(15_000, 50);
		expect(reviews).toEqual([]);
	}, 60_000);

	test("a review runs beside instinct's call: a slow instinct call does not hold up a due review", async () => {
		const h = await session(cruise({ instinctLatencyMs: (call) => (call === 0 ? 300 : 9000) }));
		const reviews = recordReviews(h);
		await h.run(12_000, 50);
		expect(reviews.length).toBeGreaterThan(0);
		expect(reviews.some((r) => r.instinctOut)).toBe(true);
		const { instruction } = h.runtime.state.control;
		expect(reviews[0]!.at - instruction!.startedAt).toBeLessThan(REVIEW_MS + 300);
	}, 60_000);

	test("instinct's calls go on while a review is out, one at a time, and the review slows none of them", async () => {
		const h = await session(cruise({ reviewLatencyMs: () => 7000, instinctLatencyMs: () => 300 }));
		const instinct = recordInstinct(h);
		const reviews = recordReviews(h);
		await h.run(14_000, 50);
		const during = instinct.filter((c) => c.reviewOut);
		expect(reviews.length).toBeGreaterThan(0);
		expect(during.length).toBeGreaterThanOrEqual(5);
		const gaps = instinct.slice(1).map((c, i) => c.at - instinct[i]!.at);
		expect(Math.max(...gaps)).toBeLessThan(1500);
		expect(h.sim.heldKeys).toEqual(["forward"]);
	}, 60_000);

	test("like every request it starts on a picture that shows every input so far: one that the mind's look has not yet reached waits for a later picture", async () => {
		const h = await session(cruise());
		const { instruction } = h.runtime.state.control;

		while (h.clock.now() < instruction!.startedAt + REVIEW_MS - 40) await h.run(10, 10);
		await h.drive(h.runtime.direct({ kind: "look", yaw: degrees(15), pitch: degrees(0), overMs: 0 }, "look"));
		await h.run(3000, 20);
		let state = initialSession(SESSION_ID, SIM_PROFILE);
		let reviews = 0;
		const unshown: number[] = [];

		for (const e of await h.runtime.controller.journal()) {
			if (e.kind === "decision-started" && isReview(e.basis)) {
				reviews += 1;

				if (!pictureShowsInputs(state, e.observation)) unshown.push(e.at);
			}

			state = reduce(state, e).state;
		}

		expect(reviews).toBeGreaterThanOrEqual(1);
		expect(unshown).toEqual([]);
	}, 60_000);

	test("a review that fails is recorded and changes nothing: no failure streak, no word to the mind, and the drive keeps its keys", async () => {
		const h = await session(cruise({ reviewScript: () => failure() }));
		const reviews = recordReviews(h);
		await untilHeld(h);
		const { instruction } = h.runtime.state.control;
		await h.run(instruction!.validUntil - h.clock.now() - 200, 50);
		expect(reviews.length).toBeGreaterThanOrEqual(2);
		expect(h.runtime.state.failures).toEqual({ calls: 0, reported: false });
		expect(h.runtime.notices.filter((n) => /failing|switched/.test(n.notice.text))).toEqual([]);
		expect(h.sim.heldKeys).toEqual(["forward"]);
		const journal = await h.runtime.controller.journal();
		expect(journal.filter((e) => e.kind === "decision-failed" && e.path === "review")).toHaveLength(reviews.length);
		expect(h.errors).toEqual([]);
	}, 60_000);

	test("a keep answer changes nothing and the next review comes after the interval", async () => {
		const h = await session(cruise());
		const reviews = recordReviews(h);
		const { instruction } = h.runtime.state.control;
		await h.run(instruction!.validUntil - h.clock.now() - 200, 50);
		expect(reviews.length).toBeGreaterThanOrEqual(2);
		const journal = await h.runtime.controller.journal();
		expect(journal.filter((e) => e.kind === "review-kept").length).toBeGreaterThanOrEqual(2);
		expect(h.runtime.state.control.actionMode).toBe("cruise");
		expect(journal.some((e) => e.kind === "movement-switch")).toBe(false);
	}, 60_000);

	test("its request records movement's path under cruise, and it carries the damage once and consumes none of the news that waits for instinct", async () => {
		const h = await session(cruise({ instinctLatencyMs: (call) => (call === 0 ? 300 : 6500) }));
		await untilHeld(h);
		await h.run(500, 50);
		await h.drive(h.runtime.dispatch({ kind: "visual", observation: h.runtime.state.frames.latest!, signal: { kind: "damage", from: 20, to: 18 }, screen: h.runtime.state.screen }));
		const reviewsBefore = h.review.packets.length;
		await h.run(5500, 50);
		expect(h.review.packets.length).toBeGreaterThan(reviewsBefore);
		expect(h.review.packets.at(-1)!.damage).toEqual({ from: 20, to: 18 });
		expect(h.runtime.state.control.instruction?.pendingDamage).toEqual({ from: 20, to: 18 });
		await h.run(4000, 50);
		expect(h.review.packets.filter((p) => p.damage !== null)).toHaveLength(1);
		expect(h.instinct.packets.filter((p) => p.damage !== null)).toHaveLength(1);
		const journal = await h.runtime.controller.journal();
		const started = journal.flatMap((e) => (e.kind === "decision-started" && isReview(e.basis) ? [e.basis] : []));
		expect(started.length).toBeGreaterThan(0);
		expect(started.every((basis) => basis.path === "movement" && basis.actionMode === "cruise")).toBe(true);
	}, 60_000);

	test("the GUI controller waits for a review in flight, and instinct does not start while the GUI controller works", async () => {
		const h = await session(cruise({ reviewLatencyMs: () => 3000 }));

		for (let waited = 0; waited < 8000 && h.runtime.state.inflight.review === null; waited += 20) await h.run(20, 20);
		expect(h.runtime.state.inflight.review).not.toBeNull();
		h.world.screen = "inventory";
		let both = 0;

		for (let waited = 0; waited < 6000; waited += 20) {
			await h.run(20, 20);

			if (h.runtime.state.inflight.review !== null && h.runtime.state.inflight.gui !== null) both += 1;
		}

		expect(both).toBe(0);
		expect(h.gui.calls).toBeGreaterThan(0);
	}, 60_000);
});

const runningActions = (journal: readonly SessionEvent[]) => journal.flatMap((e) => (e.kind === "action" && e.state.kind === "running" ? [{ at: e.at, action: e.state.action }] : []));

/** Runs until the session holds a request of `slot`, at most `ms`. */
async function untilInflight(h: Harness, slot: "instinct" | "movement" | "review" | "gui", ms = 8000): Promise<void> {
	for (let waited = 0; waited < ms && h.runtime.state.inflight[slot] === null; waited += 20) await h.run(20, 20);
	expect(h.runtime.state.inflight[slot]).not.toBeNull();
}

/** The inputs of the world's paths applied after `from`, as the session counted them. */
const appliedAfter = async (h: Harness, from: number) => runningActions(await h.runtime.controller.journal()).filter((a) => a.at >= from && (a.action.path === "instinct" || a.action.path === "movement"));

describe("the mind switches mode while moving", () => {
	test("cruise to careful with the drive held: the keys let go at the switch, the next input is movement's, and instinct makes no further call", async () => {
		const h = await session({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: () => 300, movementScript: () => stepTo("left"), movementLatencyMs: () => 300 });
		await untilHeld(h);
		await h.run(1500, 50);
		const instinctCalls = h.instinct.calls;
		(await h.drive(h.runtime.switchMode("careful"))).unwrap("switch");
		const at = h.clock.now();
		await h.run(150, 10);
		expect(h.sim.heldKeys).toEqual([]);
		expect(h.runtime.state.control.hold).toMatchObject({ kind: "terminal", outcome: { kind: "cancelled", reason: "mode" } });
		await h.run(4000, 50);
		expect(h.instinct.calls).toBe(instinctCalls);
		const after = await appliedAfter(h, at);
		expect(after.length).toBeGreaterThan(0);
		expect(after[0]!.action.path).toBe("movement");
		expect(after.every((a) => a.action.path === "movement")).toBe(true);
		expect(h.runtime.state.control.instruction).not.toBeNull();
		expect(h.errors).toEqual([]);
	}, 60_000);

	test("careful to cruise while a move runs: the move ends, instinct drives next, and movement makes no further call", async () => {
		const h = await session({ actionMode: "careful", movementScript: () => ({ kind: "act", proposal: move("forward", 1000), confidence: null, usage: null }), movementLatencyMs: () => 200, instinctScript: () => driveTo("right"), instinctLatencyMs: () => 300 });
		await untilHeld(h);
		const movementCalls = h.movement.calls;
		(await h.drive(h.runtime.switchMode("cruise"))).unwrap("switch");
		const at = h.clock.now();
		await h.run(150, 10);
		expect(h.sim.heldKeys).toEqual([]);
		expect(h.runtime.state.control.hold).toMatchObject({ kind: "terminal", outcome: { kind: "cancelled", reason: "mode" } });
		await h.run(4000, 50);
		expect(h.movement.calls).toBeLessThanOrEqual(movementCalls + 1);
		const after = await appliedAfter(h, at);
		expect(after[0]).toMatchObject({ action: { path: "instinct", proposal: { intent: { kind: "drive", direction: "right" } } } });
		expect(after.every((a) => a.action.path === "instinct")).toBe(true);
		expect(h.sim.heldKeys).toEqual(["right"]);
	}, 60_000);

	test("a switch to the mode in force changes nothing: the keys stay held and the fence does not move", async () => {
		const h = await session({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: () => 300 });
		await untilHeld(h);
		const { fence } = h.runtime.state.control;
		const revokes = h.sim.revokes.length;
		(await h.drive(h.runtime.switchMode("cruise"))).unwrap("switch");
		await h.run(100, 10);
		expect(h.sim.heldKeys).toEqual(["forward"]);
		expect(h.runtime.state.control.fence).toBe(fence);
		expect(h.sim.revokes.length).toBe(revokes);
	}, 60_000);

	test("a call that started before the switch is refused when it returns and never applied, whether or not the stand-in gives up on abort", async () => {
		for (const [from, to] of [["cruise", "careful"], ["careful", "cruise"]] as const) {
			for (const ignoreAbort of [true, false]) {
				const path = from === "cruise" ? "instinct" : "movement";
				const slow = (call: number) => (call === 0 ? 300 : 3000);
				const h = await session({ actionMode: from, ignoreAbort, instinctScript: () => driveTo(), movementScript: () => stepTo(), instinctLatencyMs: slow, movementLatencyMs: slow });
				await untilInflight(h, path);
				await h.run(500, 50);
				const pending = h.runtime.state.inflight[path]!;
				(await h.drive(h.runtime.switchMode(to))).unwrap("switch");
				await h.run(4000, 50);
				const journal = await h.runtime.controller.journal();
				expect(runningActions(journal).filter((a) => a.action.decision === pending.decision)).toEqual([]);
				expect(h.refusals).toContainEqual({ path, reason: "stale-basis" });
				expect(h.runtime.state.inflight[path]).toBeNull();
				await h.finish();
				open.splice(open.indexOf(h), 1);
			}
		}
	}, 120_000);

	test("the switch does not abort the GUI controller's call: it finishes, and the new mode's path follows the instruction when the game screen is back", async () => {
		const h = await session({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: () => 300, movementScript: () => stepTo(), movementLatencyMs: () => 300, guiLatencyMs: () => 2500 });
		await untilHeld(h);
		h.world.screen = "inventory";
		await untilInflight(h, "gui");
		(await h.drive(h.runtime.switchMode("careful"))).unwrap("switch");
		expect(h.runtime.state.control).toMatchObject({ actionMode: "careful", owner: "gui" });
		const at = h.clock.now();
		await untilOwner(h, "movement", 12_000);
		await h.run(3000, 50);
		const journal = await h.runtime.controller.journal();
		expect(journal.some((e) => e.kind === "decision-failed" && e.path === "gui")).toBe(false);
		expect(journal.some((e) => e.kind === "action" && e.state.kind === "running" && e.state.action.path === "gui")).toBe(true);
		const after = (await appliedAfter(h, at)).filter((a) => a.at > at);
		expect(after.length).toBeGreaterThan(0);
		expect(after.every((a) => a.action.path === "movement")).toBe(true);
	}, 60_000);

	test("the switch is kept across a crash and a restart", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "mode-switch-")), "agent.sqlite");
		const h = await session({ file, actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: () => 300 });
		await untilHeld(h);
		(await h.drive(h.runtime.switchMode("careful"))).unwrap("switch");
		await h.run(500, 50);
		await h.crash();
		await h.restart();
		expect(h.runtime.state.control.actionMode).toBe("careful");
		expect(h.runtime.notices.some((n) => n.notice.text.includes("Action mode: careful"))).toBe(true);
	}, 60_000);
});

describe("movement switches while moving", () => {
	test("from a review while the drive is held: the keys let go, the mind gets the notice with the new mode line, and the next input is movement's", async () => {
		const h = await session({
			actionMode: "cruise",
			instinctScript: () => driveTo(),
			instinctLatencyMs: () => 300,
			movementScript: () => stepTo("left"),
			movementLatencyMs: () => 300,
			reviewScript: () => ({ kind: "switch", mode: "careful", why: text("the walk is going in circles", 120), usage: null }),
		});

		await untilHeld(h);

		for (let waited = 0; waited < 9000 && h.runtime.state.control.actionMode === "cruise"; waited += 20) await h.run(20, 20);
		expect(h.runtime.state.control.actionMode).toBe("careful");
		const at = h.clock.now();
		await h.run(150, 10);
		expect(h.sim.heldKeys).toEqual([]);
		const notice = h.runtime.notices.find((n) => n.notice.text.startsWith("Movement switched to careful"));
		expect(notice?.notice).toMatchObject({ urgent: false, frame: true });
		expect(notice?.notice.text).toContain("the walk is going in circles");
		expect(notice?.notice.text).toContain(describeActionMode("careful"));
		expect(notice?.notice.text).toContain(`Your instruction "${h.runtime.state.control.instruction!.text}" stands.`);
		const instinctCalls = h.instinct.calls;
		await h.run(4000, 50);
		expect(h.instinct.calls).toBe(instinctCalls);
		const after = await appliedAfter(h, at);
		expect(after.length).toBeGreaterThan(0);
		expect(after.every((a) => a.action.path === "movement")).toBe(true);
		expect(h.review.calls).toBe(1);
		expect(h.errors).toEqual([]);
	}, 60_000);

	test("the mind wins: a review that started before the mind's switch, or before a new instruction, is refused and the mode stays", async () => {
		const changes: [string, (h: Harness) => Promise<void>][] = [
			["the mind's switch to careful and back", async (h) => void (await h.drive(h.runtime.switchMode("careful")), await h.drive(h.runtime.switchMode("cruise")))],
			["a new instruction", async (h) => void (await h.drive(h.runtime.setInstruction("turn and go left", 20, null)))],
			["a stop", async (h) => void (await h.drive(h.runtime.stopMovement()))],
		];

		for (const [, change] of changes) {
			const h = await session({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: () => 300, reviewLatencyMs: () => 3000, reviewScript: () => ({ kind: "switch", mode: "careful", why: text("it is going nowhere", 120), usage: null }) });
			await untilInflight(h, "review");
			await h.run(300, 50);
			await change(h);
			const mode = h.runtime.state.control.actionMode;
			await h.run(3500, 50);
			expect(h.runtime.state.control.actionMode).toBe(mode);
			expect(mode).toBe("cruise");
			expect(h.refusals.filter((r) => r.path === "movement").length).toBeGreaterThan(0);
			const journal = await h.runtime.controller.journal();
			expect(journal.filter((e) => e.kind === "movement-switch" && e.at < h.clock.now() - 3000)).toEqual([]);
			expect(h.runtime.notices.filter((n) => n.notice.text.startsWith("Movement switched"))).toEqual([]);
			await h.finish();
			open.splice(open.indexOf(h), 1);
		}
	}, 120_000);
});

/**
 * Replays the journal and returns, for every input of the instinct or movement path the session counted as applied, the mode and the number of
 * mode changes its request started under, and those at the moment it was applied; and for every switch movement's answer made, the same for the
 * request that asked for it and the instruction revision it started under.
 */
function modesAcrossSwitches(journal: readonly SessionEvent[]) {
	const started = new Map<string, { actionMode: ActionMode; changes: number; instruction: number | null }>();
	const deciders = new Map<string, { decision: string | null; path: string }>();
	const counted = new Set<string>();
	const applied: { path: string; startedUnder: ActionMode | null; changesSince: number | null; inForce: ActionMode }[] = [];
	const switched: { answeredUnder: ActionMode | null; changesSince: number | null; sameInstruction: boolean }[] = [];
	let state = initialSession(SESSION_ID, SIM_PROFILE);
	let changes = 0;

	for (const e of journal) {
		const before = state;
		state = reduce(state, e).state;

		if (state.control.actionMode !== before.control.actionMode) changes += 1;

		if (e.kind === "decision-started") started.set(e.decision, { actionMode: e.basis.actionMode, changes, instruction: e.basis.instructionRevision === null ? null : Number(e.basis.instructionRevision) });

		if (e.kind === "action" && e.state.kind !== "terminal") deciders.set(e.action, { decision: e.state.action.decision, path: e.state.action.path });

		if (e.kind === "movement-switch" && state.control.actionMode !== before.control.actionMode) {
			const request = started.get(e.decision);
			switched.push({ answeredUnder: request?.actionMode ?? null, changesSince: request === undefined ? null : changes - 1 - request.changes, sameInstruction: request?.instruction === (before.control.instruction === null ? null : Number(before.control.instruction.revision)) });
		}

		for (const { action } of state.control.applied) {
			const decider = deciders.get(action);

			if (counted.has(action) || decider === undefined || (decider.path !== "instinct" && decider.path !== "movement")) continue;
			counted.add(action);
			const request = decider.decision === null ? undefined : started.get(decider.decision);
			applied.push({ path: decider.path, startedUnder: request?.actionMode ?? null, changesSince: request === undefined ? null : changes - request.changes, inForce: state.control.actionMode });
		}
	}

	return { applied, switched };
}

describe("for any order of switches, answers, delays and failures, from either starting mode", () => {
	const plan = (steps: readonly (readonly [string, number])[]) => ({ answer: (call: number) => steps[call % steps.length]![0], latency: (call: number) => steps[call % steps.length]![1] });

	test("no input decided on a request that started under one mode is applied after a later switch, every input applied came from the path of the mode in force then, and a switch of movement's came from a request that was still current", async () => {
		await hegel.testAsync(
			async (tc) => {
				const actionMode = tc.draw(gs.sampledFrom(["cruise", "careful"] as const));
				const ignoreAbort = tc.draw(gs.booleans());
				const latencies = gs.sampledFrom([100, 700, 3000, 9000]);
				const instinct = plan(tc.draw(gs.arrays(gs.tuples(gs.sampledFrom(["answer", "fail"] as const), latencies), { minSize: 1, maxSize: 5 })));
				const movement = plan(tc.draw(gs.arrays(gs.tuples(gs.sampledFrom(["answer", "fail", "cruise"] as const), latencies), { minSize: 1, maxSize: 5 })));
				const review = plan(tc.draw(gs.arrays(gs.tuples(gs.sampledFrom(["keep", "fail", "take-over"] as const), latencies), { minSize: 1, maxSize: 5 })));
				const mind = tc.draw(gs.arrays(gs.tuples(gs.sampledFrom([200, 900, 2500, 6000]), gs.sampledFrom(["cruise", "careful", "instruct"] as const)), { maxSize: 4 }));
				const failed = () => new DecisionError({ why: "transport", message: "the service is down" });

				const h = await session({
					actionMode,
					ignoreAbort,
					instinctScript: (_packet, call) => (instinct.answer(call) === "fail" ? failed() : driveTo()),
					instinctLatencyMs: instinct.latency,
					movementScript: (_packet, call) => (movement.answer(call) === "fail" ? failed() : movement.answer(call) === "cruise" ? { kind: "switch", mode: "cruise", why: text("steady walking fits", 120), usage: null } : stepTo()),
					movementLatencyMs: movement.latency,
					reviewScript: (_packet, call) => (review.answer(call) === "fail" ? failed() : review.answer(call) === "keep" ? { kind: "keep", usage: null } : { kind: "switch", mode: "careful", why: text("it is going nowhere", 120), usage: null }),
					reviewLatencyMs: review.latency,
				});

				const { validUntil } = h.runtime.state.control.instruction!;

				for (const [gap, what] of mind) {
					await h.run(gap, 50);

					if (what === "instruct") await h.drive(h.runtime.setInstruction("turn and go left", 20, null));
					else await h.drive(h.runtime.switchMode(what));
				}

				await h.run(Math.max(0, Math.min(validUntil, h.clock.now() + 12_000) - h.clock.now()), 50);
				const { applied, switched } = modesAcrossSwitches(await h.runtime.controller.journal());
				expect(applied.filter((a) => a.startedUnder !== a.inForce || a.changesSince !== 0)).toEqual([]);
				expect(applied.filter((a) => a.path !== worldPathOf(a.inForce))).toEqual([]);
				expect(switched.filter((s) => s.changesSince !== 0 || !s.sameInstruction)).toEqual([]);
				expect(checkBridgeLog(h.sim, 120)).toEqual([]);
				expect(h.errors).toEqual([]);
				await h.finish();
				open.splice(open.indexOf(h), 1);
			},
			{ testCases: 200 },
		);
	}, 180_000);
});
