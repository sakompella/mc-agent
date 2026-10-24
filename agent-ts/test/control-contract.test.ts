import { afterEach, describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { AgentSession, DecisionFailure, Effect, EventBody } from "../../sandbox/src/bridge/domain.ts";
import { degrees } from "../../sandbox/src/bridge/domain.ts";
import { commandId, text } from "../../sandbox/src/bridge/ids.ts";
import type { MovementScript } from "../src/policy/scripted.ts";
import { Harness } from "../src/sim/harness.ts";
import { gameScreen, move, Rig, t } from "./support.ts";

const inventoryScreen = () => gameScreen({ kind: "inventory", title: "Inventory" });

const CHANGES = ["new-instruction", "clear-instruction", "stop", "pause-and-resume", "gui-handoff", "screen-opens", "screen-closes", "death", "damage", "restart", "idle"] as const;

type Change = (typeof CHANGES)[number];

const REPLIES = ["act", "hand-back-not-movement", "hand-back-unsure", "failed-timeout", "failed-parse", "failed-aborted", "gui-finished-ok", "gui-finished-gave-up"] as const;

type ReplyKind = (typeof REPLIES)[number];

/** The replies a controller on this path can give: the GUI controller never hands back, the movement controller never finishes a GUI job. */
const repliesOf = (path: "movement" | "gui"): readonly ReplyKind[] => REPLIES.filter((r) => (path === "gui" ? !r.startsWith("hand-back") : !r.startsWith("gui-finished")));

const change = (rig: Rig, what: Change): void => {
	rig.advance(100);

	switch (what) {
		case "new-instruction":
			rig.instruct("walk to the next tree");
			break;
		case "clear-instruction":
			rig.send({ kind: "instruction", instruction: null, observation: null });
			break;
		case "stop":
			rig.send({ kind: "operator", command: { kind: "stop", id: commandId("op-stop") } });
			break;
		case "pause-and-resume":
			rig.send({ kind: "operator", command: { kind: "pause", id: commandId("op-pause") } });
			rig.send({ kind: "operator", command: { kind: "resume", id: commandId("op-resume") } });
			break;
		case "gui-handoff":
			rig.send({ kind: "gui-handoff", instruction: null, why: "agent" });
			break;
		case "screen-opens":
			rig.signal({ kind: "screen", value: "inventory" }, inventoryScreen());
			break;
		case "screen-closes":
			rig.signal({ kind: "screen", value: "game" }, gameScreen());
			break;
		case "death":
			rig.signal({ kind: "death", seen: t("the screen went red") }, gameScreen());
			break;
		case "damage":
			rig.signal({ kind: "damage", from: 20, to: 14 });
			break;
		case "restart":
			rig.boot();
			break;
		case "idle":
			rig.advance(2000);
			break;
	}
};

const failure = (kind: ReplyKind): DecisionFailure => (kind === "failed-timeout" ? "timeout" : kind === "failed-aborted" ? "aborted" : "parse");

/** What the policy of a decision answers with, as the event the controllers dispatch for it. */
const reply = (kind: ReplyKind, path: "movement" | "gui", { decision }: ReturnType<Rig["start"]>): EventBody => {
	switch (kind) {
		case "act":
			return { kind: "decision-returned", decision, path, proposal: path === "gui" ? { intent: { kind: "tap", key: "close_screen" }, stopWhen: [], reason: t("close") } : move() };
		case "hand-back-not-movement":
			return { kind: "hand-back", decision, reason: "not-movement", why: t("this is a menu") };
		case "hand-back-unsure":
			return { kind: "hand-back", decision, reason: "unsure", why: t("I cannot tell") };
		case "gui-finished-ok":
			return { kind: "gui-finished", decision, outcome: t("closed the inventory"), ok: true };
		case "gui-finished-gave-up":
			return { kind: "gui-finished", decision, outcome: t("could not find the slot"), ok: false };
		case "failed-timeout":
		case "failed-parse":
		case "failed-aborted":
			return { kind: "decision-failed", decision, path, why: failure(kind), detail: null };
	}
};

type Late = {
	path: "movement" | "gui";
	kind: ReplyKind;
	priorFailures: number;
	/** The reply's identity is still the one the session waits for and acts under. */
	current: boolean;
	before: AgentSession;
	after: AgentSession;
	effects: readonly Effect[];
};

/** Changes that each leave a GUI decision's reply no longer current: the fence moves, or the GUI controller loses the input. */
const ENDS_GUI_AUTHORITY = ["stop", "screen-closes", "restart"] as const satisfies readonly Change[];

/**
 * A decision starts, authority changes in generated order, and then its reply arrives late. `stale` fixes a GUI decision whose reply is a GUI
 * result and inserts one change that ends its authority among the drawn ones, so a test about late GUI results draws only those.
 */
const lateReply = (tc: hegel.TestCase, stale?: "gui-result"): Late => {
	const path = stale === undefined ? tc.draw(gs.sampledFrom(["movement", "gui"] as const)) : "gui";
	const rig = new Rig().boot().instruct();

	if (path === "gui") rig.signal({ kind: "screen", value: "inventory" }, inventoryScreen());
	const priorFailures = tc.draw(gs.integers({ minValue: 0, maxValue: 2 }));

	for (let i = 0; i < priorFailures; i++) {
		const earlier = rig.start(path);
		rig.send({ kind: "decision-failed", decision: earlier.decision, path, why: "timeout", detail: null });
	}

	const started = rig.start(path);
	const at = rig.state;
	const kind = tc.draw(gs.sampledFrom(stale === undefined ? repliesOf(path) : (["gui-finished-ok", "gui-finished-gave-up"] as const)));
	const changes = tc.draw(gs.arrays(gs.sampledFrom(CHANGES), { maxSize: 6 }));

	if (stale !== undefined) changes.splice(tc.draw(gs.integers({ minValue: 0, maxValue: changes.length })), 0, tc.draw(gs.sampledFrom(ENDS_GUI_AUTHORITY)));

	for (const what of changes) change(rig, what);
	const before = rig.state;
	rig.effects.length = 0;
	rig.send(reply(kind, path, started), rig.t + 50);
	const { control } = before;

	const current =
		before.inflight[path]?.decision === started.decision &&
		control.fence === at.control.fence &&
		before.safetyRevision === at.safetyRevision &&
		(path === "gui" ? control.owner === "gui" : control.owner === "movement" && control.instruction?.revision === at.control.instruction?.revision);

	return { path, kind, priorFailures, current, before, after: rig.state, effects: rig.effects };
};

describe("rule 3: one admission rule for every reply", () => {
	test("a reply whose request is no longer current changes no owner, instruction, fence, input or failure count, and is recorded as refused", () => {
		let stale = 0;

		hegel.test((tc) => {
			const late = lateReply(tc);

			if (late.current) return;
			stale += 1;
			expect(late.after.control).toEqual(late.before.control);
			expect(late.after.failures).toEqual(late.before.failures);
			expect(late.after.safetyRevision).toBe(late.before.safetyRevision);
			expect(late.after.mode).toBe(late.before.mode);
			expect(late.effects.filter((e) => e.kind === "refused" && e.path === late.path)).toHaveLength(1);
			expect(late.effects.filter((e) => e.kind === "start-action" || e.kind === "revoke" || e.kind === "say")).toEqual([]);
			expect(late.effects.filter((e) => e.kind === "notify")).toHaveLength(late.kind.startsWith("gui-finished") ? 1 : 0);
		});

		expect(stale).toBeGreaterThan(0);
	});

	test("a GUI result that arrives after its screen closed reaches the mind once, marked late, and nothing about who holds the input changes", () => {
		const rig = new Rig().boot().instruct();
		rig.signal({ kind: "screen", value: "inventory" }, inventoryScreen());
		const started = rig.start("gui");
		rig.signal({ kind: "screen", value: "game" }, gameScreen());
		const before = rig.state;
		rig.effects.length = 0;
		rig.send({ kind: "gui-finished", decision: started.decision, outcome: t("moved the wood into the crafting grid"), ok: true }, rig.t + 50);
		const told = rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice] : []));
		expect(told).toHaveLength(1);
		expect(told[0]?.urgent).toBe(false);
		expect(told[0]?.text).toContain("late");
		expect(told[0]?.text).toContain("moved the wood into the crafting grid");
		expect(rig.state.control).toEqual(before.control);
		expect(rig.state.control.owner).toBe("movement");
	});

	test("for any state a late GUI result is told to the mind once, marked late, and leaves the whole control state as it was", () => {
		hegel.test((tc) => {
			const late = lateReply(tc, "gui-result");
			expect(late.current).toBe(false);
			const notices = late.effects.flatMap((e) => (e.kind === "notify" ? [e.notice] : []));
			expect(notices).toHaveLength(1);
			expect(notices[0]?.urgent).toBe(false);
			expect(notices[0]?.text).toContain("late");
			expect(notices[0]?.text).toContain(late.kind === "gui-finished-ok" ? "closed the inventory" : "could not find the slot");
			expect(late.after.control).toEqual(late.before.control);
			expect(late.after.safetyRevision).toBe(late.before.safetyRevision);
			expect(late.after.mode).toBe(late.before.mode);
		});
	});

	test("a reply that is still current works: an action starts, a hand-back or GUI completion moves the input, a failure counts", () => {
		let current = 0;

		hegel.test((tc) => {
			const late = lateReply(tc);

			if (!late.current) return;
			current += 1;
			const { kind, before, after } = late;

			if (kind === "act") expect(late.effects.some((e) => e.kind === "start-action")).toBe(true);
			else if (kind === "hand-back-not-movement") expect(after.control.owner).toBe("gui");
			else if (kind === "hand-back-unsure") expect(after.control.instruction).toBeNull();
			else if (kind.startsWith("gui-finished")) {
				expect(after.control.owner).not.toBe("gui");
				expect(after.control.gui.recent.length).toBe(Math.min(6, before.control.gui.recent.length + 1));
			} else {
				const counted = late.priorFailures + 1;
				expect(after.failures.calls).toBe(counted >= 3 && kind !== "failed-aborted" ? 0 : counted);
			}
		});

		expect(current).toBeGreaterThan(0);
	});
});

describe("a journal from before replies named their path", () => {
	test("a reply without a path is refused, not a crash", () => {
		const rig = new Rig().boot().instruct();
		const started = rig.start("movement");
		const old: EventBody = JSON.parse(JSON.stringify({ kind: "decision-returned", decision: started.decision, proposal: move() }));
		rig.effects.length = 0;
		rig.send(old);
		expect(rig.effects.filter((e) => e.kind === "refused")).toHaveLength(1);
	});
});

const open: Harness[] = [];

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

/** A movement controller that only turns, so every reply is an input the bridge applies and the next decision follows it. */
const turning: MovementScript = (_packet, call) => ({
	kind: "act",
	proposal: { intent: { kind: "look", yaw: degrees(call % 2 === 0 ? 15 : -15), pitch: degrees(0), overMs: 0 }, stopWhen: [], reason: text("turn", 20) },
	confidence: null,
	usage: null,
});

describe("rule 5: decide on what the input did", () => {
	test("a movement decision starts only on a picture taken after the last applied input, and the controller does not stall waiting for one", async () => {
		const h = await Harness.create({ movementLatencyMs: () => 1200, movementScript: turning });
		open.push(h);
		await h.start();
		await h.run(30_000);
		const journal = await h.runtime.controller.journal();
		let lastApplied = Number.NEGATIVE_INFINITY;
		let starts = 0;
		const staleStarts: { startedOn: number; lastApplied: number }[] = [];

		for (const e of journal) {
			if (e.kind === "action" && e.state.kind === "running") lastApplied = e.at;

			if (e.kind !== "decision-started" || e.basis.path !== "movement") continue;
			starts += 1;
			const captured = e.observation.receivedAt - e.observation.captureAgeUpperMs;

			if (captured < lastApplied) staleStarts.push({ startedOn: captured, lastApplied });
		}

		expect(staleStarts).toEqual([]);
		expect(starts).toBeGreaterThan(5);
		expect(h.refusals.filter((r) => r.reason === "intervening-input")).toEqual([]);
	});
	test("no decision starts while the last action is still waiting to be applied, even when the bridge applies late", async () => {
		const waiting: string[] = [];
		let harness: Harness | null = null;

		const slowBridge = await Harness.create({
			sim: { tickMs: 400 },
			movementScript: turning,
			movementLatencyMs: () => {
				const control = harness?.runtime.controller.state.control;

				for (const kind of [control?.hold?.kind, control?.pulse?.kind]) if (kind === "proposed" || kind === "admitted") waiting.push(kind);

				return 300;
			},
		});

		harness = slowBridge;
		open.push(slowBridge);
		await slowBridge.start();
		await slowBridge.run(30_000);

		expect(slowBridge.movement.calls).toBeGreaterThan(5);
		expect(waiting).toEqual([]);
		expect(slowBridge.refusals.filter((r) => r.reason === "intervening-input")).toEqual([]);
	});
});
