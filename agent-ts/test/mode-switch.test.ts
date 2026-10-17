import { afterEach, describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { agentTools, type ToolHost } from "../src/agent-tools.ts";
import { CAREFUL_LAYERS, CRUISE_LAYERS, describeActionMode } from "../src/describe.ts";
import type { ActionMode, ActionProposal } from "../src/domain.ts";
import { degrees } from "../src/domain.ts";
import { bridgeInstant, commandId, instant } from "../src/ids.ts";
import { initialSession, replay } from "../src/reduce.ts";
import { Harness, type HarnessOptions } from "../src/sim/harness.ts";
import { type Direction, isReview } from "../src/domain.ts";
import { text } from "../src/ids.ts";
import { DecisionError, type PolicyResult } from "../src/policy/policy.ts";
import { move, Rig, SESSION, profile, t } from "./support.ts";

const open: Harness[] = [];

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

const driveTo = (direction: Direction = "forward"): PolicyResult => ({ kind: "act", proposal: { intent: { kind: "drive", direction, gait: "walk", jump: false }, stopWhen: [], reason: text("forward-medium", 60) }, confidence: 0.9, usage: null });

const stepTo = (direction: Direction = "forward"): PolicyResult => ({ kind: "act", proposal: move(direction, 500), confidence: 0.9, usage: null });

/** The keys the bridge holds, so a test can wait for a hold to run. */
async function untilHeld(h: Harness, ms = 5000): Promise<void> {
	for (let waited = 0; waited < ms && h.sim.heldKeys.length === 0; waited += 20) await h.run(20, 20);
	expect(h.sim.heldKeys.length).toBeGreaterThan(0);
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

	test("it neither carries nor consumes the news that waits on the instruction", () => {
		const rig = moving("cruise");
		rig.signal({ kind: "damage", from: 20, to: 18 });
		const waiting = rig.state.control.instruction;
		rig.start("movement");
		expect(rig.state.control.instruction).toEqual(waiting);
		expect(waiting?.pendingDamage).not.toBeNull();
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

	const host = (calls: string[]): ToolHost => ({ setInstruction: ok, stopMovement: ok, direct: ok, handOffToGui: ok, notes: ok, recall: ok, say: ok, switchMode: async (mode) => (calls.push(mode), (await import("better-result")).Result.ok(`now ${mode}`)) });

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

	test("its request records movement's path under cruise, and it carries and consumes none of the news that waits for instinct", async () => {
		const h = await session(cruise({ instinctLatencyMs: (call) => (call === 0 ? 300 : 6500) }));
		await untilHeld(h);
		await h.run(500, 50);
		await h.drive(h.runtime.dispatch({ kind: "visual", observation: h.runtime.state.frames.latest!, signal: { kind: "damage", from: 20, to: 18 }, screen: h.runtime.state.screen }));
		const reviewsBefore = h.review.packets.length;
		await h.run(5500, 50);
		expect(h.review.packets.length).toBeGreaterThan(reviewsBefore);
		expect(h.review.packets.at(-1)!.damage).toBeNull();
		expect(h.runtime.state.control.instruction?.pendingDamage).toEqual({ from: 20, to: 18 });
		await h.run(4000, 50);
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
