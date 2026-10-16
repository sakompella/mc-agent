import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { DecisionBasis } from "../src/domain.ts";
import { degrees, worldPathOf } from "../src/domain.ts";
import { decisionId } from "../src/ids.ts";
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
