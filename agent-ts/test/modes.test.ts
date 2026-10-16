import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { pictureShowsInputs } from "../src/admit.ts";
import type { ActionProposal, DecisionBasis } from "../src/domain.ts";
import { degrees, worldPathOf } from "../src/domain.ts";
import { bridgeInstant, commandId, decisionId, instant } from "../src/ids.ts";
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

describe("a reply counts only from the path that fits the action mode it started under (rule 3)", () => {
	test("instinct acts only in cruise and movement only in careful; any other reply is refused as wrong-mode and changes no control", () => {
		hegel.test((tc) => {
			const mode = tc.draw(gs.sampledFrom(["cruise", "careful"] as const));
			const path = tc.draw(gs.sampledFrom(["instinct", "movement"] as const));
			const startedUnder = tc.draw(gs.sampledFrom(["cruise", "careful"] as const));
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
		rig.send({ kind: "hand-back", decision: started.decision, reason: "unsure", why: t("the instruction names nothing I can see") });
		expect(rig.state.inflight.instinct).toBeNull();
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
