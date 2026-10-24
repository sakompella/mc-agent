import { afterEach, describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { pictureShowsInputs } from "../src/admit.ts";
import type { ActionProposal, DecisionBasis, Direction, SessionEvent } from "../../sandbox/src/bridge/domain.ts";
import { degrees, isReview, worldPathOf } from "../../sandbox/src/bridge/domain.ts";
import { bridgeInstant, commandId, decisionId, instant, text } from "../../sandbox/src/bridge/ids.ts";
import { DecisionError, type InstinctResult } from "../src/policy/policy.ts";
import type { MovementScript } from "../src/policy/scripted.ts";
import { checkBridgeLog } from "../../sandbox/test/sim/game-sim.ts";
import { Harness, type HarnessOptions } from "../src/sim/harness.ts";
import { BOOT, move, Rig, t } from "./support.ts";

const look = { intent: { kind: "look", yaw: degrees(15), pitch: degrees(0), overMs: 0 }, stopWhen: [], reason: t("turn") } as const;

describe("the action mode is a session value", () => {
	test("the first boot sets the run's mode and a later boot keeps it", () => {
		const rig = new Rig().boot(undefined, "", "cruise");
		expect(rig.state.control.actionMode).toBe("cruise");
		rig.boot(undefined, "", "careful");
		expect(rig.state.control.actionMode).toBe("cruise");
	});

	test("a boot that names no mode starts careful", () => {
		const rig = new Rig();
		rig.send({ kind: "boot", boot: BOOT, capabilities: ["move", "look"], bridge: null });
		expect(rig.state.control.actionMode).toBe("careful");
	});
});

/** The paths that answer with an action, and the mode each request started under. Movement's request that started under cruise is its review, which holds no input and has its own tests (mode-switch.test.ts). */
const REPLYING_PATHS = [
	["instinct", "cruise"],
	["instinct", "careful"],
	["movement", "careful"],
] as const;

describe("a reply counts only from the path that fits the action mode it started under (rule 3)", () => {
	test("instinct acts only in cruise and movement only in careful; any other reply is refused as wrong-mode and changes no control", () => {
		hegel.test((tc) => {
			const mode = tc.draw(gs.sampledFrom(["cruise", "careful"] as const));
			const [path, startedUnder] = tc.draw(gs.sampledFrom(REPLYING_PATHS));
			const proposal = tc.draw(gs.sampledFrom([move(), look]));
			const rig = new Rig().boot(undefined, "", mode).instruct();
			const observation = rig.observation();
			const { control } = rig.state;
			const decision = decisionId(rig.state.counters.decision + 1);
			const basis: DecisionBasis = { observation: observation.id, safetyRevision: rig.state.safetyRevision, instructionRevision: control.instruction?.revision ?? null, fence: control.fence, path, actionMode: startedUnder };
			rig.send({ kind: "decision-started", decision, basis, observation });
			const before = rig.state.control;
			rig.effects.length = 0;
			rig.send({ kind: "decision-returned", decision, path, proposal });
			const fits = path === worldPathOf(mode) && startedUnder === mode;
			expect(rig.effects.some((e) => e.kind === "start-action")).toBe(fits);

			if (fits) return;
			expect(rig.effects.filter((e) => e.kind === "refused")).toEqual([expect.objectContaining({ path, reason: "wrong-mode" })]);
			expect(rig.state.control).toEqual(before);
		});
	});

	test("a hand-back from instinct in cruise is taken from instinct's own request", () => {
		const rig = new Rig().boot(undefined, "", "cruise").instruct();
		const started = rig.start("instinct");
		rig.send({ kind: "hand-back", decision: started.decision, path: "instinct", reason: "unsure", why: t("the instruction names nothing I can see") });
		expect(rig.state.inflight.instinct).toBeNull();
		expect(rig.state.control.instruction).toBeNull();
	});

	test("a hand-back is taken on the path it names, so one that arrives after its request was given up is refused on that path", () => {
		const rig = new Rig().boot(undefined, "", "cruise").instruct();
		const started = rig.start("instinct");
		rig.send({ kind: "decision-failed", decision: started.decision, path: "instinct", why: "timeout", detail: null });
		rig.effects.length = 0;
		rig.send({ kind: "hand-back", decision: started.decision, path: "instinct", reason: "unsure", why: t("late") });
		expect(rig.effects.filter((e) => e.kind === "refused")).toEqual([expect.objectContaining({ path: "instinct", reason: "stale-basis" })]);
	});

	test("a hand-back from a journal written before hand-backs named their path is movement's", () => {
		const rig = new Rig().boot().instruct();
		const started = rig.start("movement");
		rig.send({ kind: "hand-back", decision: started.decision, reason: "unsure", why: t("old") });
		expect(rig.state.inflight.movement).toBeNull();
		expect(rig.state.control.instruction).toBeNull();
	});
});

describe("hold and pulse", () => {
	const interact = { intent: { kind: "hold-interaction", button: "use", duration: 2000, anchor: null }, stopWhen: [], reason: t("hold use") } as const;
	const direct = (rig: Rig, proposal: ActionProposal) => rig.send({ kind: "direct", observation: rig.observation(), proposal });

	test("within one path a pulse runs alongside the hold and does not end it", () => {
		const rig = new Rig().boot();
		direct(rig, interact);
		direct(rig, look);
		expect([rig.state.control.hold?.kind, rig.state.control.pulse?.kind]).toEqual(["proposed", "proposed"]);
		expect(rig.effects.filter((e) => e.kind === "start-action")).toHaveLength(2);
	});

	test("a new hold replaces the hold and leaves the pulse; a stop ends both", () => {
		const rig = new Rig().boot();
		direct(rig, interact);
		direct(rig, look);
		const pulse = rig.state.control.pulse;
		direct(rig, { ...interact, intent: { ...interact.intent, button: "attack" } });
		expect(rig.state.control.pulse).toEqual(pulse);
		direct(rig, { intent: { kind: "stop" }, stopWhen: [], reason: t("stop") });
		expect(rig.state.control.hold?.kind === "proposed" && rig.state.control.hold.action.proposal.intent.kind).toBe("stop");
		expect(rig.state.control.pulse).toMatchObject({ kind: "terminal", outcome: { kind: "superseded" } });
	});

	test("an action from another path ends both slots: the mind's direct action suspends movement's hold", () => {
		const rig = new Rig().boot().instruct();
		rig.returned(rig.start(), move());
		expect(rig.state.control.hold?.kind).toBe("proposed");
		direct(rig, look);
		expect(rig.state.control.hold).toMatchObject({ kind: "terminal", outcome: { kind: "superseded" } });
		expect(rig.state.control.pulse?.kind).toBe("proposed");
	});

	test("no decision starts while either slot waits to be applied, and both count once each when applied", () => {
		const rig = new Rig().boot();
		direct(rig, interact);
		const hold = rig.state.control.hold;

		if (hold?.kind !== "proposed") throw new Error("the hold should be proposed");
		rig.send({ kind: "action", action: hold.action.id, state: { kind: "running", action: hold.action, command: commandId("c1"), appliedAt: bridgeInstant(1), appliedLocal: instant(rig.t) } });
		rig.advance(200);
		expect(pictureShowsInputs(rig.state, rig.observation())).toBe(true);
		direct(rig, look);
		expect(pictureShowsInputs(rig.state, rig.observation())).toBe(false);
		const pulse = rig.state.control.pulse;

		if (pulse?.kind !== "proposed") throw new Error("the pulse should be proposed");
		rig.send({ kind: "action", action: pulse.action.id, state: { kind: "running", action: pulse.action, command: commandId("c2"), appliedAt: bridgeInstant(2), appliedLocal: instant(rig.t) } });
		expect(rig.state.control.applied.map((a) => a.kind)).toEqual(["hold-interaction", "look"]);
		expect(rig.state.control.hold?.kind).toBe("running");
	});
});

const driveForward: ActionProposal = { intent: { kind: "drive", direction: "forward", gait: "walk", jump: false }, stopWhen: [], reason: t("forward-medium") };

/** Applies the newest proposed action of a slot, as the bridge would report it. */
const apply = (rig: Rig, slot: "hold" | "pulse"): void => {
	const held = rig.state.control[slot];

	if (held?.kind !== "proposed") throw new Error(`the ${slot} should be proposed`);
	rig.send({ kind: "action", action: held.action.id, state: { kind: "running", action: held.action, command: commandId(`c-${held.action.id}`), appliedAt: bridgeInstant(1), appliedLocal: instant(rig.t) } });
};

describe("the slots a started action ends are named in its effect", () => {
	const startedEnds = (rig: Rig) => rig.effects.flatMap((e) => (e.kind === "start-action" ? [e.ends] : [])).at(-1);
	const stop: ActionProposal = { intent: { kind: "stop" }, stopWhen: [], reason: t("stop") };

	test("a hold ends the hold, a pulse beside its path's hold ends the pulse, and a stop or another path's action ends both; the state agrees", () => {
		const rig = new Rig().boot(undefined, "", "cruise").instruct();
		rig.returned(rig.start("instinct"), driveForward);
		expect(startedEnds(rig)).toEqual(["hold"]);
		apply(rig, "hold");
		rig.advance(200);
		rig.returned(rig.start("instinct"), look);
		expect(startedEnds(rig)).toEqual(["pulse"]);
		expect(rig.state.control.hold?.kind).toBe("running");
		apply(rig, "pulse");
		rig.advance(200);
		rig.returned(rig.start("instinct"), stop);
		expect(startedEnds(rig)).toEqual(["hold", "pulse"]);
		expect(rig.state.control.pulse).toMatchObject({ kind: "terminal", outcome: { kind: "superseded" } });
		rig.returned(rig.start("instinct"), driveForward);
		apply(rig, "hold");
		rig.send({ kind: "direct", observation: rig.observation(), proposal: look });
		expect(startedEnds(rig)).toEqual(["hold", "pulse"]);
		expect(rig.state.control.hold).toMatchObject({ kind: "terminal", outcome: { kind: "superseded" } });
	});
});

describe("sustained instinct failure", () => {
	test("the effect that stops renewing the drive carries the reason the hold ends with", () => {
		const rig = new Rig().boot(undefined, "", "cruise").instruct();
		rig.returned(rig.start("instinct"), driveForward);
		apply(rig, "hold");

		for (let i = 0; i < 3; i++) {
			rig.advance(1500);
			const started = rig.start("instinct");
			rig.send({ kind: "decision-failed", decision: started.decision, path: "instinct", why: "transport", detail: null });
		}

		const stopped = rig.effects.find((e) => e.kind === "stop-renewing");
		expect(stopped).toMatchObject({ kind: "stop-renewing", reason: "decision-failed" });
		expect(rig.state.control.hold).toMatchObject({ kind: "terminal", outcome: { kind: "cancelled", reason: "decision-failed" } });
	});
});

describe("the drive", () => {
	test("a drive from instinct holds until the instruction ends, with the stops of every hold; no other path may propose one", () => {
		const rig = new Rig().boot(undefined, "", "cruise").instruct("walk to the tree", 20_000);
		rig.returned(rig.start("instinct"), driveForward);
		const started = rig.effects.find((e) => e.kind === "start-action");

		if (started?.kind !== "start-action") throw new Error("the drive should start");
		expect(started.action.validUntil).toBe(rig.state.control.instruction!.validUntil);
		expect(started.action.proposal.stopWhen.map((s) => s.kind)).toEqual(["screen-changed", "death"]);

		const careful = new Rig().boot().instruct();
		careful.returned(careful.start("movement"), driveForward);
		const direct = new Rig().boot();
		direct.send({ kind: "direct", observation: direct.observation(), proposal: driveForward });

		for (const r of [careful, direct]) expect(r.effects.filter((e) => e.kind === "refused").map((e) => e.kind === "refused" && e.reason)).toEqual(["capability"]);
	});
});

describe("own continuing input is not intervening input (rule 3)", () => {
	test("in careful, a look chosen while movement's own move runs is admitted and the move keeps running", () => {
		const rig = new Rig().boot().instruct();
		rig.returned(rig.start("movement"), move("forward", 1000));
		apply(rig, "hold");
		rig.advance(200);
		rig.effects.length = 0;
		rig.returned(rig.start("movement"), look);
		expect(rig.effects.filter((e) => e.kind === "refused")).toEqual([]);
		expect([rig.state.control.hold?.kind, rig.state.control.pulse?.kind]).toEqual(["running", "proposed"]);
	});

	test("in cruise, a look beside the drive is admitted and applied once, the drive keeps its keys, and stop ends both", () => {
		const rig = new Rig().boot(undefined, "", "cruise").instruct();
		rig.returned(rig.start("instinct"), driveForward);
		apply(rig, "hold");
		rig.advance(200);
		rig.returned(rig.start("instinct"), look);
		apply(rig, "pulse");
		expect(rig.state.control.hold?.kind).toBe("running");
		expect(rig.state.control.applied.map((a) => a.kind)).toEqual(["drive", "look"]);
		rig.advance(200);
		rig.returned(rig.start("instinct"), { intent: { kind: "stop" }, stopWhen: [], reason: t("stop") });
		expect(rig.state.control.hold?.kind === "proposed" && rig.state.control.hold.action.proposal.intent.kind).toBe("stop");
	});

	test("input of another path applied since the picture still refuses the reply", () => {
		const rig = new Rig().boot().instruct();
		const started = rig.start("movement");
		rig.advance(100);
		rig.send({ kind: "direct", observation: rig.observation(), proposal: look });
		apply(rig, "pulse");
		rig.effects.length = 0;
		rig.returned(started, look);
		expect(rig.effects.filter((e) => e.kind === "refused").map((e) => e.kind === "refused" && e.reason)).toEqual(["intervening-input"]);
	});
});

const open: Harness[] = [];

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

const driveTo = (direction: Direction = "forward"): InstinctResult => ({ kind: "act", proposal: { intent: { kind: "drive", direction, gait: "walk", jump: false }, stopWhen: [], reason: text("forward-medium", 60) }, confidence: 0.9, usage: null });

const turnResult = (yaw: number): InstinctResult => ({ kind: "act", proposal: { intent: { kind: "look", yaw: degrees(yaw), pitch: degrees(0), overMs: 0 }, stopWhen: [], reason: text("look-left-small", 60) }, confidence: 0.9, usage: null });

const failure = () => new DecisionError({ why: "transport", message: "the service is down" });

/** A simulated run whose main model gives one instruction and then only reads, so the instruction stands while the test watches. */
async function session(options: HarnessOptions): Promise<Harness> {
	const h = await Harness.create(options);
	open.push(h);
	await h.start();

	for (let i = 0; i < 200 && h.runtime.state.control.instruction === null; i++) await h.run(50, 50);
	h.agent.passive = true;

	return h;
}

/** The keys the bridge holds, every `stepMs` for `ms`. */
async function heldOver(h: Harness, ms: number, stepMs = 20): Promise<{ at: number; keys: readonly string[] }[]> {
	const samples: { at: number; keys: readonly string[] }[] = [];

	for (let waited = 0; waited < ms; waited += stepMs) {
		await h.run(stepMs, stepMs);
		samples.push({ at: h.clock.now(), keys: h.sim.heldKeys });
	}

	return samples;
}

/** Runs until the bridge holds a key, at most `ms`. */
async function untilHeld(h: Harness, ms = 5000): Promise<void> {
	for (let waited = 0; waited < ms && h.sim.heldKeys.length === 0; waited += 20) await h.run(20, 20);
	expect(h.sim.heldKeys.length).toBeGreaterThan(0);
}

/** Runs until the session's input owner is `owner`, at most `ms`. */
async function untilOwner(h: Harness, owner: "none" | "movement" | "gui", ms = 6000): Promise<void> {
	for (let waited = 0; waited < ms && h.runtime.state.control.owner !== owner; waited += 20) await h.run(20, 20);
	expect(h.runtime.state.control.owner).toBe(owner);
}

const runningEvents = (journal: readonly SessionEvent[]) => journal.flatMap((e) => (e.kind === "action" && e.state.kind === "running" ? [e.state.action] : []));

describe("cruise in a simulated session", () => {
	test("the drive keeps the keys held while instinct takes 5 s for its next answer, and no renewal counts as applied input", async () => {
		const h = await session({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: (call) => (call === 0 ? 300 : 5000) });
		await untilHeld(h);
		const samples = await heldOver(h, 9000);
		expect(samples.filter((s) => s.keys.length === 0)).toEqual([]);
		expect(h.instinct.calls).toBeGreaterThanOrEqual(2);
		const journal = await h.runtime.controller.journal();
		const drives = runningEvents(journal).filter((a) => a.proposal.intent.kind === "drive");
		const leases = h.sim.applied.filter((a) => a.kind === "hold").length;
		expect(new Set(drives.map((a) => a.id)).size).toBe(drives.length);
		expect(leases).toBeGreaterThan(drives.length * 10);
		expect(h.movement.calls).toBe(0);
	}, 60_000);

	test("a look beside the drive is applied once and the drive keeps its keys; a stop lets go", async () => {
		const h = await session({ actionMode: "cruise", instinctScript: (_p, call) => (call === 0 ? driveTo() : call === 1 ? turnResult(-15) : call === 2 ? driveTo() : { kind: "act", proposal: { intent: { kind: "stop" }, stopWhen: [], reason: text("stop", 60) }, confidence: 0.9, usage: null }), instinctLatencyMs: () => 600 });
		await untilHeld(h);
		const samples = await heldOver(h, 1500);
		expect(samples.filter((s) => s.keys.length === 0)).toEqual([]);
		expect(h.sim.applied.filter((a) => a.kind === "look")).toHaveLength(1);
		await h.run(3000, 50);
		expect(h.instinct.calls).toBeGreaterThanOrEqual(4);
		expect(h.sim.heldKeys).toEqual([]);
		expect(h.sim.applied.some((a) => a.kind === "release")).toBe(true);
	}, 60_000);

	const ends: [string, (h: Harness) => Promise<void>][] = [
		["the instruction is cleared", async (h) => void (await h.drive(h.runtime.stopMovement()))],
		["a new screen opens", async (h) => void (h.world.screen = "inventory")],
		["the agent dies", async (h) => void (await h.drive(h.runtime.dispatch({ kind: "visual", observation: h.runtime.state.frames.latest!, signal: { kind: "death", seen: text("the death screen", 40) }, screen: h.runtime.state.screen })))],
		["the operator stops", async (h) => void (await h.drive(h.runtime.send({ kind: "stop", id: commandId("op-stop") })))],
	];

	for (const [what, end] of ends) {
		test(`the drive ends when ${what}`, async () => {
			const h = await session({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: () => 300 });
			await untilHeld(h);
			await end(h);
			await h.run(400, 20);
			expect(h.sim.heldKeys).toEqual([]);
			expect(h.runtime.state.control.hold?.kind).not.toBe("running");
		}, 60_000);
	}

	test("a screen that opens while instinct's call is out waits for that call before the GUI controller starts one", async () => {
		const h = await session({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: (call) => (call === 0 ? 300 : 3000) });
		await untilHeld(h);
		await h.run(400, 20);
		expect(h.runtime.state.inflight.instinct).not.toBeNull();
		h.world.screen = "inventory";
		let both = 0;

		for (let waited = 0; waited < 5000; waited += 50) {
			await h.run(50, 50);

			if (h.runtime.state.inflight.instinct !== null && h.runtime.state.inflight.gui !== null) both += 1;
		}

		expect(both).toBe(0);
		expect(h.gui.calls).toBeGreaterThan(0);
	}, 60_000);

	test("a not-movement hand-back ends the drive's keys within a lease, keeps the instruction, and the GUI controller makes a call", async () => {
		const handBack: InstinctResult = { kind: "hand-back", reason: "not-movement", why: text("a menu needs a click", 120), usage: null };
		const h = await session({ actionMode: "cruise", instinctScript: (_p, call) => (call === 0 ? driveTo() : handBack), instinctLatencyMs: () => 300 });
		await untilHeld(h);
		await untilOwner(h, "gui");
		await h.run(300, 20);
		expect(h.sim.heldKeys).toEqual([]);
		const later = await heldOver(h, 1000);
		expect(later.filter((s) => s.keys.length > 0)).toEqual([]);
		expect(h.runtime.state.control.instruction).not.toBeNull();
		expect(h.gui.calls).toBeGreaterThan(0);
	}, 60_000);

	test("a screen that opens after the 8 s limit gave up on an instinct call waits until that call has settled before the GUI controller starts one", async () => {
		const h = await session({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: (call) => (call === 0 ? 15_000 : 300) });
		await h.run(9000, 100);
		expect(h.runtime.state.inflight.instinct).toBeNull();
		expect(h.runtime.state.failures.calls).toBe(1);
		h.world.screen = "inventory";
		await h.run(4000, 100);
		expect(h.gui.calls).toBe(0);
		expect(h.runtime.state.control.owner).toBe("gui");
		await h.run(4000, 100);
		expect(h.gui.calls).toBeGreaterThan(0);
	}, 60_000);

	test("the 8 s limit gives up on a GUI call too, and the next GUI call starts only once that call has settled", async () => {
		const h = await session({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: () => 300, guiLatencyMs: (call) => (call === 0 ? 15_000 : 300) });
		h.world.screen = "inventory";
		await h.run(9500, 100);
		const journal = await h.runtime.controller.journal();
		const first = journal.find((e) => e.kind === "decision-started" && e.basis.path === "gui");
		expect(journal.some((e) => e.kind === "decision-failed" && e.path === "gui" && e.why === "timeout")).toBe(true);
		await h.run(first!.at + 14_000 - h.clock.now(), 100);
		expect(h.gui.calls).toBe(1);
		await h.run(3000, 100);
		expect(h.gui.calls).toBeGreaterThan(1);
	}, 60_000);

	test("the drive ends with the instruction's own time limit", async () => {
		const h = await session({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: () => 300 });
		await untilHeld(h);
		const instruction = h.runtime.state.control.instruction!;
		await h.run(instruction.validUntil - h.clock.now() + 400, 50);
		expect(h.runtime.state.control.instruction).toBeNull();
		expect(h.sim.heldKeys).toEqual([]);
		expect(checkBridgeLog(h.sim, 120)).toEqual([]);
	}, 60_000);

	test("after instinct keeps failing, renewal stops and the keys lapse within a lease, the instruction stands, the mind is told once, and a later answer drives again", async () => {
		const h = await session({ actionMode: "cruise", instinctScript: (_p, call) => (call >= 1 && call <= 4 ? failure() : driveTo()), instinctLatencyMs: () => 300 });
		await untilHeld(h);
		const revokes = h.sim.revokes.length;

		for (let i = 0; i < 400 && !h.runtime.state.failures.reported; i++) await h.run(20, 20);
		expect(h.runtime.state.failures.reported).toBe(true);
		await h.run(320, 20);
		expect(h.sim.heldKeys).toEqual([]);
		expect(h.sim.revokes.length).toBe(revokes);
		expect(h.runtime.state.control.instruction).not.toBeNull();
		expect(h.runtime.state.control.hold).toMatchObject({ kind: "terminal", outcome: { kind: "cancelled", reason: "decision-failed" } });

		for (let i = 0; i < 1000 && h.sim.heldKeys.length === 0; i++) await h.run(50, 50);
		expect(h.instinct.calls).toBeGreaterThanOrEqual(6);
		expect(h.sim.heldKeys).toEqual(["forward"]);
		const told = h.runtime.notices.filter((n) => n.notice.text.startsWith("Instinct keeps failing"));
		expect(told).toHaveLength(1);
		expect(told[0]?.notice.urgent).toBe(true);
		expect(told[0]?.notice.text).toContain("keep walking forward");
		expect(told[0]?.notice.text).toContain("still stands");
	}, 60_000);

	test("one unresolved instinct call at a time: after the 8 s limit gives up on a call, the next starts only once that call has settled", async () => {
		const h = await session({ actionMode: "cruise", instinctScript: () => driveTo(), instinctLatencyMs: (call) => (call === 0 ? 15_000 : 300) });
		const started: number[] = [];
		const propose = h.instinct.propose.bind(h.instinct);
		h.instinct.propose = (packet, signal) => {
			started.push(h.clock.now());

			return propose(packet, signal);
		};

		await h.run(18_000, 100);
		const journal = await h.runtime.controller.journal();
		const starts = journal.flatMap((e) => (e.kind === "decision-started" && e.basis.path === "instinct" ? [e.at] : []));
		const gaveUp = journal.find((e) => e.kind === "decision-failed" && e.path === "instinct");
		expect(gaveUp).toMatchObject({ why: "timeout" });
		expect(gaveUp!.at - starts[0]!).toBeGreaterThanOrEqual(8000);
		expect(starts.length).toBeGreaterThan(1);
		expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(15_000);
		expect(started).toEqual(starts);
	}, 60_000);
});

describe("mode exclusivity in simulated sessions", () => {
	test("in cruise movement makes no call and applies nothing; in careful instinct makes zero calls", async () => {
		for (const actionMode of ["cruise", "careful"] as const) {
			const h = await session({ actionMode });
			await h.run(8000, 100);
			const journal = await h.runtime.controller.journal();
			const paths = new Set(runningEvents(journal).map((a) => a.path));
			const started = new Set(journal.flatMap((e) => (e.kind === "decision-started" && e.basis.path !== "gui" && !isReview(e.basis) ? [e.basis.path] : [])));

			if (actionMode === "cruise") {
				expect([h.movement.calls, h.instinct.calls > 0, paths.has("movement"), [...started]]).toEqual([0, true, false, ["instinct"]]);
			} else {
				expect([h.instinct.calls, h.movement.calls > 0, paths.has("instinct"), [...started]]).toEqual([0, true, false, ["movement"]]);
			}
		}
	}, 60_000);
});

describe("mode exclusivity and the held drive, for any order of answers, delays and failures", () => {
	const ANSWERS = ["forward", "back", "left", "right", "look", "stop", "fail"] as const;

	test("no input of the path that does not fit the mode is applied, and while a drive runs the bridge holds exactly its keys", async () => {
		await hegel.testAsync(
			async (tc) => {
				const actionMode = tc.draw(gs.sampledFrom(["cruise", "careful"] as const));
				const steps = tc.draw(gs.arrays(gs.tuples(gs.sampledFrom(ANSWERS), gs.sampledFrom([100, 700, 3000, 9000])), { minSize: 1, maxSize: 8 }));

				const answer = (path: "instinct" | "movement"): MovementScript<InstinctResult> => (_packet, call) => {
					const [what] = steps[call % steps.length]!;

					if (what === "fail") return failure();

					if (what === "look") return turnResult(15);

					if (what === "stop") return { kind: "act", proposal: { intent: { kind: "stop" }, stopWhen: [], reason: text("stop", 60) }, confidence: 0.9, usage: null } satisfies InstinctResult;

					return path === "instinct" ? driveTo(what) : ({ kind: "act", proposal: move(what), confidence: 0.9, usage: null } satisfies InstinctResult);
				};

				const latency = (call: number) => steps[call % steps.length]![1];
				const h = await session({ actionMode, instinctScript: answer("instinct"), movementScript: answer("movement"), instinctLatencyMs: latency, movementLatencyMs: latency });
				const mismatched: string[] = [];

				for (let at = 0; at < 12_000; at += 50) {
					await h.run(50, 50);
					const { hold } = h.runtime.state.control;

					if (hold?.kind === "running" && hold.action.proposal.intent.kind === "drive" && JSON.stringify(h.sim.heldKeys) !== JSON.stringify([hold.action.proposal.intent.direction])) mismatched.push(`${h.clock.now()}: ${h.sim.heldKeys.join("+")}`);
				}

				const applied = runningEvents(await h.runtime.controller.journal()).map((a) => a.path);
				const other = actionMode === "cruise" ? "movement" : "instinct";
				await h.finish();
				open.splice(open.indexOf(h), 1);
				expect(mismatched).toEqual([]);
				expect(applied).not.toContain(other);
				expect((actionMode === "cruise" ? h.movement : h.instinct).calls).toBe(0);
			},
			{ testCases: 12 },
		);
	}, 120_000);
});

describe("careful in a simulated session", () => {
	const moveResult = (duration: 250 | 500 | 1000): InstinctResult => ({ kind: "act", proposal: move("forward", duration), confidence: null, usage: null });

	test("a move runs its chosen duration and no longer, and a decision started during it turns without stopping it", async () => {
		const h = await session({ actionMode: "careful", movementScript: (_p, call) => (call === 0 ? moveResult(1000) : turnResult(15)), movementLatencyMs: (call) => (call === 0 ? 300 : 200) });
		await untilHeld(h);
		await h.run(2500, 50);
		const journal = await h.runtime.controller.journal();
		const moved = runningEvents(journal).find((a) => a.proposal.intent.kind === "move")!;
		const ended = journal.find((e) => e.kind === "action" && e.action === moved.id && e.state.kind === "terminal");
		expect(ended?.kind === "action" && ended.state.kind === "terminal" && ended.state.outcome).toEqual({ kind: "expired" });
		expect(moved.validUntil - moved.issuedAt).toBe(1000);
		const holds = h.sim.holds.filter((hold) => hold.commandId.startsWith(`${moved.id}.`));
		expect(Math.max(...holds.map((hold) => hold.toClock ?? Number.POSITIVE_INFINITY))).toBeLessThanOrEqual(moved.validUntil + 120);
		const turnedDuring = runningEvents(journal).filter((a) => a.proposal.intent.kind === "look" && a.issuedAt < moved.validUntil);
		expect(turnedDuring.length).toBeGreaterThan(0);
		expect(h.refusals).toEqual([]);
		expect(h.instinct.calls).toBe(0);
	}, 60_000);

	test("a reply that takes 3 s is admitted and its move runs its whole duration (no age rule)", async () => {
		const h = await session({ actionMode: "careful", movementScript: () => moveResult(500), movementLatencyMs: () => 3000 });
		await h.run(8000, 100);
		const journal = await h.runtime.controller.journal();
		const moves = runningEvents(journal).filter((a) => a.proposal.intent.kind === "move");
		expect(moves.length).toBeGreaterThan(0);
		expect(moves.every((a) => a.validUntil - a.issuedAt === 500)).toBe(true);
		expect(h.refusals).toEqual([]);
	}, 60_000);

	test("a not-movement hand-back lets go of a running move within a lease, and the GUI controller makes a call", async () => {
		const handBack: InstinctResult = { kind: "hand-back", reason: "not-movement", why: text("a menu needs a click", 120), usage: null };
		const h = await session({ actionMode: "careful", movementScript: (_p, call) => (call === 0 ? moveResult(1000) : handBack), movementLatencyMs: () => 200 });
		await untilHeld(h);
		await untilOwner(h, "gui");
		await h.run(300, 20);
		expect(h.sim.heldKeys).toEqual([]);
		await h.run(1500, 50);
		expect(h.gui.calls).toBeGreaterThan(0);
	}, 60_000);

	test("a hand-back clears the instruction and tells the mind, as before", async () => {
		const h = await session({ actionMode: "careful", movementScript: () => ({ kind: "hand-back", reason: "unsure", why: text("the instruction names nothing in view", 120), usage: null }), movementLatencyMs: () => 300 });
		await h.run(2000, 50);
		expect(h.runtime.state.control.instruction).toBeNull();
		expect(h.runtime.notices.some((n) => n.notice.text.startsWith("The movement controller handed back: the instruction names nothing in view"))).toBe(true);
	}, 60_000);
});
