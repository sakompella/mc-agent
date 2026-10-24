import { afterEach, describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Value } from "typebox/value";
import { type AssistantMessage, fauxAssistantMessage, fauxText, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ActionOutcome, Direction, SessionEvent } from "../../sandbox/src/bridge/domain.ts";
import { degrees, liveActions, nothingDelegated } from "../../sandbox/src/bridge/domain.ts";
import { bootId, bridgeInstant, commandId, instant, text } from "../../sandbox/src/bridge/ids.ts";
import type { HubFrame } from "../src/observation.ts";
import { pictureNotes } from "../src/picture-notes.ts";
import { carefulText } from "../src/policy/careful.ts";
import { DecisionError, type InstinctResult } from "../src/policy/policy.ts";
import type { MovementScript } from "../src/policy/scripted.ts";
import { checkBridgeLog } from "../../sandbox/test/sim/game-sim.ts";
import { initialSession, reduce, replay } from "../src/reduce.ts";
import { Harness, type HarnessOptions, SESSION_ID, SIM_PROFILE } from "../src/sim/harness.ts";
import { COMPLETION_PICTURE_WAIT_MS, IDLE_WAKE_MS } from "../src/runtime.ts";
import { agentTools } from "../src/agent-tools.ts";
import { initialScreen } from "../../sandbox/src/bridge/screen.ts";
import { move, Rig } from "./support.ts";

const open: Harness[] = [];

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

const driveTo = (direction: Direction): InstinctResult => ({ kind: "act", proposal: { intent: { kind: "drive", direction, gait: "walk", jump: false }, stopWhen: [], reason: text("forward-medium", 60) }, confidence: 0.9, usage: null });

const stepTo = (direction: Direction): InstinctResult => ({ kind: "act", proposal: move(direction, 500), confidence: 0.9, usage: null });

const driveForward = driveTo("forward");

const stepForward = stepTo("forward");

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

	test("in careful the request text lists a direct action once, under what the mind did and not under the last outcomes", async () => {
		const h = await session(world("careful"));
		await h.run(2000, 50);
		const before = h.movement.packets.length;
		await h.drive(h.runtime.direct({ kind: "look", yaw: degrees(30), pitch: degrees(0), overMs: 0 }, "look"));
		await h.run(4000, 50);
		const told = h.movement.packets.slice(before).find((p) => p.mindActions.length > 0);
		const said = carefulText(told!);
		expect(said.split(told!.mindActions[0]!)).toHaveLength(2);
		expect(said.split("Last outcomes:\n")[1]?.split("\nScreen:")[0]).not.toContain("turn the camera");
	}, 60_000);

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

describe("periodic mind observations", () => {
	test("observing any active instruction changes no control state, refuses old revisions, and replays", () => {
		hegel.test((tc) => {
			const mode = tc.draw(gs.sampledFrom(MODES));
			const delay = tc.draw(gs.integers({ minValue: 0, maxValue: 300_000 }));
			const rig = new Rig().boot(undefined, "", mode).instruct();
			const instruction = rig.state.control.instruction;

			if (instruction === null) throw new Error("instruction required");
			const control = rig.state.control;
			const observed = rig.advance(delay).send({ kind: "mind-observe", instructionRevision: instruction.revision, observation: rig.observation() });
			expect(observed.state.control).toEqual(control);
			expect(observed.effects).toHaveLength(1);
			expect(observed.effects[0]?.kind).toBe("notify");
			rig.instruct("new instruction");
			const obsolete = rig.send({ kind: "mind-observe", instructionRevision: instruction.revision, observation: rig.observation() });
			expect(obsolete.effects).toEqual([]);
			expect(replay(initialSession(rig.state.id, rig.state.profile), rig.journal)).toEqual(rig.state);
		});
	});

	for (const actionMode of MODES) {
		test(`in ${actionMode}, a configured cadence sends only newer proven pictures and keeps the instruction`, async () => {
			const h = await session({ ...world(actionMode), mindObserveMs: 1000 });
			const instruction = h.runtime.state.control.instruction;
			const initial = h.runtime.submissions;
			await h.run(3500, 50);
			const observations = h.runtime.notices.slice(-10).filter(({ notice }) => notice.text.startsWith("Periodic observation"));
			expect(observations.length).toBeGreaterThanOrEqual(1);
			const frames = observations.map(({ notice }) => notice.observation?.id);
			expect(frames.every((frame) => frame !== undefined)).toBe(true);
			expect(new Set(frames).size).toBe(frames.length);
			expect(h.runtime.submissions).toBeGreaterThan(initial);
			expect(h.runtime.state.control.instruction?.revision).toBe(instruction?.revision);

			for (const { notice } of observations) {
				expect(notice.onlyIfIdle).toBe(true);
				expect(notice.text).toContain("Action mode:");
				expect(notice.text).toContain("Recent outcomes:");
			}
		});
	}

	test("off by default, while repeated reconsider calls cannot postpone configured observations", async () => {
		const off = await session(world("careful"));
		await off.run(2500, 50);
		expect(off.runtime.notices.some(({ notice }) => notice.observation !== undefined)).toBe(false);
		const on = await session({ ...world("careful"), mindObserveMs: 1000 });

		for (let i = 0; i < 8; i++) {
			await on.runtime.reconsider(300);
			on.runtime.onTurn(fauxAssistantMessage(fauxText("waiting")));
			await on.run(500, 50);
		}

		expect(on.runtime.notices.filter(({ notice }) => notice.observation !== undefined).length).toBeGreaterThanOrEqual(2);
	});

	test("a frozen frame is not resent while a slow movement call still permits observations", async () => {
		const h = await session({ ...world("careful"), mindObserveMs: 1000, movementLatencyMs: () => 6000 });
		await h.run(1500, 50);
		const before = h.runtime.notices.filter(({ notice }) => notice.observation !== undefined);
		expect(before.length).toBeGreaterThan(0);
		const current = h.runtime.hub.latest();

		if (current === null) throw new Error("a frame is required");
		const latest = h.runtime.hub.latest.bind(h.runtime.hub);
		h.runtime.hub.latest = () => current;
		await h.run(3500, 50);
		const frozen = h.runtime.notices.filter(({ notice }) => notice.observation !== undefined);
		expect(frozen.length - before.length).toBeLessThanOrEqual(1);
		h.runtime.hub.latest = latest;
		await h.run(4000, 50);
		expect(h.runtime.notices.filter(({ notice }) => notice.observation !== undefined).length).toBeGreaterThan(frozen.length);
	});

	test("capture order is strict within a boot and across boot changes", async () => {
		const h = await session({ ...world("careful"), movementLatencyMs: () => 6000 });
		await h.run(500, 50);
		const current = h.runtime.hub.latest();
		const instruction = h.runtime.state.control.instruction;

		if (current === null || instruction === null) throw new Error("a frame and instruction are required");

		const observe = async () => {
			const frame = h.runtime.hub.latest();

			if (frame === null) throw new Error("frame required");
			await h.drive(h.runtime.dispatch({ kind: "mind-observe", instructionRevision: instruction.revision, observation: frame.observation }));
		};

		await observe();
		await h.run(3000, 50);
		const before = h.runtime.submissions;
		const latest = h.runtime.hub.latest.bind(h.runtime.hub);
		h.runtime.hub.latest = () => current;
		await observe();
		expect(h.runtime.submissions).toBe(before);
		h.runtime.hub.latest = () => ({ ...current, observation: { ...current.observation, bridgeBoot: bootId("different-boot"), capturedAtUtc: "2000-01-01T00:00:00.000Z" } });
		await observe();
		expect(h.runtime.submissions).toBe(before);
		h.runtime.hub.latest = () => ({ ...current, observation: { ...current.observation, bridgeBoot: bootId("different-boot"), capturedAtUtc: "2099-01-01T00:00:00.000Z" } });
		await observe();
		expect(h.runtime.submissions).toBe(before + 1);
		h.runtime.hub.latest = latest;
	});

	for (const change of ["instruction", "gui"] as const) {
		test(`a delayed observation is dropped after ${change} changes its delegation`, async () => {
			const h = await session({ ...world("careful"), movementLatencyMs: () => 6000 });
			await h.run(500, 50);
			const frame = h.runtime.hub.latest();
			const instruction = h.runtime.state.control.instruction;

			if (frame === null || instruction === null) throw new Error("a frame and instruction are required");
			const observation = await h.runtime.controller.dispatch({ kind: "mind-observe", instructionRevision: instruction.revision, observation: frame.observation });
			h.runtime.hub.latest = () => frame;

			if (change === "instruction") await h.drive(h.runtime.setInstruction("second instruction", 120, null));
			else await h.drive(h.runtime.handOffToGui("inspect"));
			const before = h.runtime.submissions;
			await h.drive(h.runtime.apply(observation));
			expect(h.runtime.submissions).toBe(before);
		});
	}

	test("a delayed observation is dropped if its frame no longer shows all input", async () => {
		const h = await session({ ...world("careful"), movementLatencyMs: () => 6000 });
		await h.run(500, 50);
		const frame = h.runtime.hub.latest();
		const instruction = h.runtime.state.control.instruction;

		if (frame === null || instruction === null) throw new Error("the run needs a frame and instruction");
		const observation = await h.runtime.controller.dispatch({ kind: "mind-observe", instructionRevision: instruction.revision, observation: frame.observation });
		const before = h.runtime.submissions;
		await h.runtime.controller.dispatch({ kind: "direct", observation: frame.observation, proposal: { intent: { kind: "look", yaw: degrees(10), pitch: degrees(0), overMs: 0 }, reason: text("look", 60), stopWhen: [] } });
		await h.drive(h.runtime.apply(observation));
		expect(h.runtime.submissions).toBe(before);
	});

	test("observations skip a busy mind instead of interrupting or queuing, then resume on the cadence", async () => {
		const h = await session({ ...world("careful"), mindObserveMs: 1000 });
		let thinking = false;
		let interrupted = false;

		const next = async (_context: TranscriptContext, options: { signal?: AbortSignal } | undefined): Promise<AssistantMessage> => {
			h.faux.appendResponses([next]);
			thinking = true;
			options?.signal?.addEventListener("abort", () => { interrupted = true; }, { once: true });
			await h.clock.sleep(4500);
			thinking = false;

			return fauxAssistantMessage(fauxText("read"));
		};

		h.faux.setResponses([next]);
		await h.player("think about this");
		await h.run(500, 50);
		expect(thinking).toBe(true);
		const count = h.runtime.notices.filter(({ notice }) => notice.observation !== undefined).length;
		await h.run(3000, 50);
		expect(interrupted).toBe(false);
		expect(h.runtime.notices.filter(({ notice }) => notice.observation !== undefined)).toHaveLength(count);
		await h.run(2500, 50);
		expect(h.runtime.notices.filter(({ notice }) => notice.observation !== undefined).length - count).toBeLessThanOrEqual(1);
		expect(h.errors).toEqual([]);
	});
});

const GOAL_A = "walk straight ahead";

const GOAL_B = "turn and go left";

const MIND_WORLD_PATH = { cruise: "instinct", careful: "movement" } as const;

const userText = (message: Message | undefined): string => {
	if (message?.role !== "user") return "";

	return Array.isArray(message.content) ? message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n") : message.content;
};

/** What the scripted controllers do under each goal: A goes forward, B goes left. */
const goalScripts = (): Pick<HarnessOptions, "instinctScript" | "movementScript"> => ({
	instinctScript: (packet) => driveTo(packet.instruction === GOAL_A ? "forward" : "left"),
	movementScript: (packet) => stepTo(packet.instruction === GOAL_A ? "forward" : "left"),
});

/**
 * A scripted mind: it sets goal A when the game starts and, when a player named tb_ writes, thinks for `thinkMs` and then sets goal B.
 * Every other message is read and left alone. It returns every request it was sent.
 */
function mindWithGoals(h: Harness, thinkMs: number) {
	const requests: Message[][] = [];

	const instruct = (instruction: string): AssistantMessage => fauxAssistantMessage([fauxText("Going."), fauxToolCall("move", { instruction, seconds: 90 })], { stopReason: "toolUse" });

	const next = async (context: TranscriptContext, options: { signal?: AbortSignal } | undefined): Promise<AssistantMessage> => {
		h.faux.appendResponses([next]);
		requests.push([...context.messages]);
		const last = context.messages.at(-1);

		if (last?.role === "toolResult") return fauxAssistantMessage(fauxText("Okay."));
		const body = userText(last);
		const think = async (ms: number): Promise<boolean> => (await Promise.race([h.clock.sleep(ms).then(() => false), new Promise<boolean>((resolve) => (options?.signal === undefined ? undefined : options.signal.addEventListener("abort", () => resolve(true), { once: true })))]));

		if (/^tb_\S+ wrote in chat/.test(body)) return (await think(thinkMs)) ? fauxAssistantMessage("", { stopReason: "aborted" }) : instruct(GOAL_B);

		if (body.startsWith("The game has started")) return (await think(300)) ? fauxAssistantMessage("", { stopReason: "aborted" }) : instruct(GOAL_A);

		return fauxAssistantMessage(fauxText("Nothing to do."));
	};

	h.faux.setResponses([next]);

	return { requests };
}

/** Every request an instruction's controller was asked, with the clock when it started. */
function recordCalls(h: Harness): { at: number; instruction: string }[] {
	const calls: { at: number; instruction: string }[] = [];

	for (const policy of [h.instinct, h.movement]) {
		const propose = policy.propose.bind(policy);
		policy.propose = (packet, signal) => {
			calls.push({ at: h.clock.now(), instruction: packet.instruction });

			return propose(packet, signal);
		};
	}

	return calls;
}

const instructionEvents = (journal: readonly SessionEvent[]) => journal.flatMap((e) => (e.kind === "instruction" && e.instruction !== null ? [{ at: e.at, id: e.id, text: String(e.instruction.text) }] : []));

/**
 * The inputs the session counted as applied (the reducer put them in `control.applied`), each with the instruction revision of the request that
 * decided it and the one in force when it was counted. Rebuilt by running the reducer over the journal, so it is what the session did. An input
 * the bridge applied that the session had already ended (a renewal in flight when the goal changed) is not counted: the bridge's own log is
 * checked with `checkBridgeLog`.
 */
function appliedUnder(journal: readonly SessionEvent[]): { action: string; path: string; decidedUnder: number | null; inForce: number | null; at: number }[] {
	const decisions = new Map<string, number | null>();
	const deciders = new Map<string, { decision: string | null; path: string }>();

	for (const e of journal) {
		if (e.kind === "decision-started") decisions.set(e.decision, e.basis.instructionRevision === null ? null : Number(e.basis.instructionRevision));

		if (e.kind === "action" && e.state.kind !== "terminal") deciders.set(e.action, { decision: e.state.action.decision, path: e.state.action.path });
	}

	const out: ReturnType<typeof appliedUnder> = [];
	const counted = new Set<string>();
	let state = initialSession(SESSION_ID, SIM_PROFILE);

	for (const e of journal) {
		state = reduce(state, e).state;

		for (const { action } of state.control.applied) {
			const decider = deciders.get(action);

			if (counted.has(action) || decider === undefined || (decider.path !== "instinct" && decider.path !== "movement")) continue;
			counted.add(action);
			out.push({ action, path: decider.path, decidedUnder: decider.decision === null ? null : (decisions.get(decider.decision) ?? null), inForce: state.control.instruction === null ? null : Number(state.control.instruction.revision), at: e.at });
		}
	}

	return out;
}

// These pin what the code does when the mind changes the goal: they fail if admission stops judging a reply by the identity it started under.
describe("the mind changes the goal while either mode runs", () => {
	for (const actionMode of MODES) {
		const path = MIND_WORLD_PATH[actionMode];
		const slow = actionMode === "cruise" ? 5000 : 3000;

		test(`in ${actionMode}: a chat from a tb_ player reaches the mind once, the mind's slow turn does not stop the ${path}, and goal B reaches the ${path}'s next request while nothing decided under goal A is applied after it`, async () => {
			const h = await Harness.create({ actionMode, ...goalScripts(), instinctLatencyMs: (call) => (call === 0 ? 300 : slow), movementLatencyMs: (call) => (call === 0 ? 300 : slow) });
			open.push(h);
			const mind = mindWithGoals(h, 6000);
			const calls = recordCalls(h);
			await h.start();
			await h.run(3000, 50);
			const chatText = "tb_alpha here: go to the left side instead";
			await h.player(chatText, "tb_alpha");
			const samples: { at: number; keys: readonly string[]; revision: number | null }[] = [];

			for (let waited = 0; waited < 12_000 && (h.runtime.state.control.instruction?.revision ?? 0) < 2; waited += 20) {
				await h.run(20, 20);
				samples.push({ at: h.clock.now(), keys: h.sim.heldKeys, revision: h.runtime.state.control.instruction?.revision ?? null });
			}

			await h.run(20_000, 50);
			const journal = await h.runtime.controller.journal();
			const [setA, setB] = instructionEvents(journal);
			const chatAt = journal.find((e) => e.kind === "chat" && String(e.arrival.text) === chatText)!.at;
			expect([setA?.text, setB?.text]).toEqual([GOAL_A, GOAL_B]);

			expect(h.runtime.notices.filter((n) => n.notice.text.includes(chatText))).toHaveLength(1);
			expect(mind.requests.at(-1)!.filter((m) => userText(m).includes(chatText))).toHaveLength(1);
			expect(setB!.at - chatAt).toBeGreaterThanOrEqual(6000);

			const during = samples.filter((s) => s.revision === 1);
			expect(during.length).toBeGreaterThan(200);

			if (actionMode === "cruise") expect(during.filter((s) => s.keys.length === 0)).toEqual([]);
			else expect(appliedUnder(journal).filter((a) => a.path === "movement" && a.at > chatAt && a.at < setB!.at).length).toBeGreaterThan(0);

			expect(calls.filter((c) => c.at < setB!.at).every((c) => c.instruction === GOAL_A)).toBe(true);
			const later = calls.filter((c) => c.at >= setB!.at);
			expect(later.length).toBeGreaterThan(0);
			expect(later.every((c) => c.instruction === GOAL_B)).toBe(true);
			expect(h.refusals.filter((r) => r.path === path).map((r) => r.reason)).toContain("stale-basis");

			const applied = appliedUnder(journal).filter((a) => a.at >= setB!.at);
			expect(applied.length).toBeGreaterThan(0);
			expect(applied.filter((a) => a.decidedUnder !== a.inForce)).toEqual([]);
			expect(h.errors).toEqual([]);
		}, 60_000);
	}
});

describe("for any order of events, whichever mode runs", () => {
	test("no input decided on a request that carried goal A is applied after the mind set goal B, whenever it changed the goal, however long the mind and each controller took and whether or not a call failed", async () => {
		await hegel.testAsync(
			async (tc) => {
				const actionMode = tc.draw(gs.sampledFrom(MODES));
				const chatAfterMs = tc.draw(gs.integers({ minValue: 1000, maxValue: 9000 }));
				const thinkMs = tc.draw(gs.sampledFrom([0, 400, 2500, 7000]));
				const steps = tc.draw(gs.arrays(gs.tuples(gs.sampledFrom(["answer", "fail"] as const), gs.sampledFrom([100, 700, 3000, 9000])), { minSize: 1, maxSize: 6 }));

				const answer =
					(act: (direction: Direction) => InstinctResult): MovementScript<InstinctResult> =>
					(packet, call) => (steps[call % steps.length]![0] === "fail" ? new DecisionError({ why: "transport", message: "the service is down" }) : act(packet.instruction === GOAL_A ? "forward" : "left"));

				const latency = (call: number): number => steps[call % steps.length]![1];
				const h = await Harness.create({ actionMode, instinctScript: answer(driveTo), movementScript: answer(stepTo), instinctLatencyMs: latency, movementLatencyMs: latency });
				open.push(h);
				mindWithGoals(h, thinkMs);
				await h.start();
				await h.run(chatAfterMs, 50);
				await h.player("tb_alpha here: go to the left side instead", "tb_alpha");

				for (let waited = 0; waited < 30_000 && instructionEvents(await h.runtime.controller.journal()).length < 2; waited += 500) await h.run(500, 50);
				await h.run(12_000, 50);
				const journal = await h.runtime.controller.journal();
				expect(instructionEvents(journal).map((i) => i.text)).toEqual([GOAL_A, GOAL_B]);
				const applied = appliedUnder(journal);
				expect(applied.filter((a) => a.decidedUnder !== a.inForce)).toEqual([]);
				expect(checkBridgeLog(h.sim, 120)).toEqual([]);
				await h.finish();
				open.splice(open.indexOf(h), 1);
			},
			{ testCases: 25 },
		);
	}, 120_000);
});

describe("direct completion pictures", () => {
	const look = { intent: { kind: "look", yaw: degrees(30), pitch: degrees(0), overMs: 0 }, stopWhen: [], reason: text("look", 60) } as const;

	/** Record the input at the conversation seam, before image limiting or a model's reply. */
	function captureInputs(h: Harness) {
		const inputs: Parameters<typeof h.runtime.controller.root.submit>[0][] = [];
		const submit = h.runtime.controller.root.submit.bind(h.runtime.controller.root);
		h.runtime.controller.root.submit = async (input, context) => {
			inputs.push(input);

			return submit(input, context);
		};

		return inputs;
	}

	/** Admit and acknowledge without starting the input controller, so frame arrival and terminal delivery can be ordered independently. */
	async function appliedLook(h: Harness) {
		const frame = h.runtime.hub.latest();

		if (frame === null) throw new Error("the run needs its opening picture");
		await h.runtime.controller.dispatch({ kind: "direct", observation: frame.observation, proposal: look });
		const held = h.runtime.state.control.pulse;

		if (held?.kind !== "proposed") throw new Error("the look should be proposed");
		await h.runtime.controller.dispatch({ kind: "action", action: held.action.id, state: { kind: "running", action: held.action, command: commandId(`c-${held.action.id}`), appliedAt: bridgeInstant(h.sim.bridgeNow()), appliedLocal: instant(h.clock.now()) } });

		return held.action;
	}

	test("a completion attaches a picture and its notes only when its capture is strictly after acknowledged input", async () => {
		const h = await idleRun();
		const inputs = captureInputs(h);
		const original = h.runtime.hub.latest();

		if (original === null) throw new Error("the run needs its opening picture");
		h.store.pin(original.observation.image);
		let latest: HubFrame = original;
		h.runtime.hub.latest = () => latest;
		await hegel.testAsync(async (tc) => {
			const action = await appliedLook(h);
			const receipt = h.runtime.state.control.applied.find((input) => input.action === action.id);

			if (receipt === undefined) throw new Error("the look should have an application receipt");
			const age = tc.draw(gs.integers({ minValue: 0, maxValue: 10_000 }));
			const captureOffset = tc.draw(gs.sampledFrom([-10_000, -1, 0, 1, 10_000]));
			latest = {
				...original,
				observation: { ...original.observation, receivedAt: instant(receipt.at + age + captureOffset), captureAgeUpperMs: age },
				crosshair: { kind: "target", name: "Stone", blocks: tc.draw(gs.integers({ minValue: 1, maxValue: 12 })) },
				heightGrid: { turn: "grid lined up with your view", rows: Array.from({ length: 5 }, () => ["0", "0", "0", "0", "0"]) },
				entities: [{ kind: "Cow", across: "left", height: "middle", blocks: 3 }],
			};
			const transition = await h.runtime.controller.dispatch({ kind: "action", action: action.id, state: { kind: "terminal", id: action.id, action, outcome: { kind: "expired" } } });
			const pending = tc.draw(gs.booleans());

			if (pending) await h.runtime.controller.dispatch({ kind: "direct", observation: latest.observation, proposal: look });
			await h.drive(h.runtime.apply(transition));
			await h.drive(h.runtime.settle());
			const input = inputs.at(-1);

			if (input?.type !== "input" || !Array.isArray(input.content)) throw new Error("the completion should be a user input");
			const image = input.content.filter((block) => block.type === "image");
			const attach = captureOffset > 0 && !pending;
			expect(image).toHaveLength(attach ? 1 : 0);
			expect(input.content.slice(2)).toEqual(attach ? pictureNotes(latest).map((text) => ({ type: "text", text })) : []);

			if (attach) expect(image[0]?.data).toBe(Buffer.from(h.store.read(latest.observation.image).unwrap("image")).toString("base64"));
		});
	});

	test("a look's completion carries a picture taken after it, however soon the completion is ready", async () => {
		const h = await idleRun();
		const inputs = captureInputs(h);
		const frames: HubFrame[] = [];
		h.runtime.hub.subscribe((event) => event.kind === "frame" && frames.push(event.frame));
		await h.drive(h.runtime.direct(look.intent, "look"));
		await h.run(3000, 50);
		const completion = inputs.find((input) => input.type === "input" && Array.isArray(input.content) && input.content.some((block) => block.type === "text" && block.text.startsWith("Your action finished")));

		if (completion?.type !== "input" || !Array.isArray(completion.content)) throw new Error("the completion should be delivered");
		const [receipt] = h.runtime.state.control.applied;

		if (receipt === undefined) throw new Error("the look should have an application receipt");
		const images = completion.content.filter((block) => block.type === "image");
		expect(images).toHaveLength(1);
		const attached = images[0]?.data ?? "";
		const taken = frames.filter((frame) => frame.observation.receivedAt - frame.observation.captureAgeUpperMs > receipt.at);
		expect(taken.map((frame) => Buffer.from(h.store.read(frame.observation.image).unwrap("image")).toString("base64"))).toContain(attached);
		expect(h.errors).toEqual([]);
	});

	const finishedNotices = (inputs: ReturnType<typeof captureInputs>) => inputs.filter((input) => input.type === "input" && Array.isArray(input.content) && input.content.some((block) => block.type === "text" && block.text.startsWith("Your action finished")));

	test("an input applied while the completion waits forces a picture taken after it", async () => {
		const h = await idleRun();
		const inputs = captureInputs(h);
		const original = h.runtime.hub.latest();

		if (original === null) throw new Error("the run needs its opening picture");
		let latest: HubFrame = original;
		h.runtime.hub.latest = () => latest;
		const takenAt = (at: number): HubFrame => ({ ...original, observation: { ...original.observation, receivedAt: instant(at), captureAgeUpperMs: 0 } });
		const first = await appliedLook(h);
		const firstReceipt = h.runtime.state.control.applied.find((input) => input.action === first.id);

		if (firstReceipt === undefined) throw new Error("the look should have an application receipt");
		const completion = await h.runtime.controller.dispatch({ kind: "action", action: first.id, state: { kind: "terminal", id: first.id, action: first, outcome: { kind: "expired" } } });
		await h.runtime.apply(completion);
		await h.run(200, 50);
		const second = await appliedLook(h);
		const secondReceipt = h.runtime.state.control.applied.find((input) => input.action === second.id);

		if (secondReceipt === undefined) throw new Error("the second look should have an application receipt");
		latest = takenAt(firstReceipt.at + 1);
		expect(latest.observation.receivedAt).toBeLessThan(secondReceipt.at);
		await h.run(300, 50);
		expect(finishedNotices(inputs)).toHaveLength(0);
		latest = takenAt(secondReceipt.at + 1);
		await h.run(200, 50);
		const [sent] = finishedNotices(inputs);
		expect(finishedNotices(inputs)).toHaveLength(1);
		expect(sent?.type === "input" && Array.isArray(sent.content) && sent.content.filter((block) => block.type === "image")).toHaveLength(1);
		expect(h.errors).toEqual([]);
	});

	test("an event that arrives while the completion waits reaches the mind first, and the completion follows once, logged under its own cursor", async () => {
		const h = await idleRun();
		const inputs = captureInputs(h);
		const original = h.runtime.hub.latest();

		if (original === null) throw new Error("the run needs its opening picture");
		h.runtime.hub.latest = () => original;
		await h.drive(h.runtime.direct(look.intent, "look"));
		await h.run(300, 50);
		await h.player("alex here: hello", "alex");
		await h.run(COMPLETION_PICTURE_WAIT_MS + 500, 50);
		const order = inputs.flatMap((input) => (input.type === "input" && Array.isArray(input.content) ? input.content.flatMap((block) => (block.type === "text" && block.text.includes("hello") ? ["chat"] : block.type === "text" && block.text.startsWith("Your action finished") ? ["completion"] : [])) : []));
		expect(order).toEqual(["chat", "completion"]);
		const cursorOf = (needle: string) => h.runtime.notices.find((n) => n.notice.text.includes(needle))?.cursor ?? Number.NaN;
		expect(cursorOf("Your action finished")).toBeLessThan(cursorOf("hello"));
		expect(h.errors).toEqual([]);
	});

	test("with no picture taken after the input, the completion goes as text once the wait is over; a later frame causes no duplicate completion, and the normal idle wake carries the latest picture", async () => {
		const h = await idleRun();
		const inputs = captureInputs(h);
		h.sim.faults.stallMode = "frozen";
		h.sim.faults.stallFramesUntil = Number.POSITIVE_INFINITY;
		const original = h.runtime.hub.latest();
		expect(original).not.toBeNull();
		await h.drive(h.runtime.direct(look.intent, "look"));
		await h.run(COMPLETION_PICTURE_WAIT_MS + 500, 50);
		const completions = () => inputs.filter((input) => input.type === "input" && Array.isArray(input.content) && input.content.some((block) => block.type === "text" && block.text.startsWith("Your action finished")));
		expect(completions()).toHaveLength(1);
		const completion = completions()[0];

		if (completion?.type !== "input" || !Array.isArray(completion.content)) throw new Error("the completion should be delivered");
		expect(completion.content).toHaveLength(1);
		const terminal = h.runtime.state.control.pulse;

		if (terminal?.kind !== "terminal") throw new Error("the input must end without waiting for a picture");
		await h.drive(h.runtime.dispatch({ kind: "action", action: terminal.id, state: terminal }));
		expect(completions()).toHaveLength(1);
		h.sim.faults.stallFramesUntil = 0;
		await h.run(1000, 50);
		expect(h.runtime.hub.latest()?.observation.id).not.toBe(original?.observation.id);
		expect(completions()).toHaveLength(1);
		expect(idleWakes(await h.runtime.controller.journal())).toHaveLength(0);
		await h.run(IDLE_WAKE_MS + 8000, 50);
		expect(completions()).toHaveLength(1);
		expect(idleWakes(await h.runtime.controller.journal())).toHaveLength(1);
		const wake = inputs.find((input) => input.type === "input" && Array.isArray(input.content) && input.content.some((block) => block.type === "text" && block.text.startsWith("Nothing has reached you")));
		expect(wake?.type === "input" && Array.isArray(wake.content) && wake.content.some((block) => block.type === "image")).toBe(true);
		expect(h.errors).toEqual([]);
	});

	test("delayed delivery uses the completed receipt even after its slot is overwritten, and omits the picture once that receipt is evicted", async () => {
		const h = await idleRun();
		const inputs = captureInputs(h);
		const action = await appliedLook(h);
		const completion = await h.runtime.controller.dispatch({ kind: "action", action: action.id, state: { kind: "terminal", id: action.id, action, outcome: { kind: "expired" } } });
		const later = await appliedLook(h);
		await h.runtime.controller.dispatch({ kind: "action", action: later.id, state: { kind: "terminal", id: later.id, action: later, outcome: { kind: "expired" } } });
		await h.run(300, 50);
		await h.drive(h.runtime.apply(completion));
		const first = inputs.at(-1);
		expect(first?.type === "input" && Array.isArray(first.content) && first.content.some((block) => block.type === "image")).toBe(true);

		const evicted = await appliedLook(h);
		const delayed = await h.runtime.controller.dispatch({ kind: "action", action: evicted.id, state: { kind: "terminal", id: evicted.id, action: evicted, outcome: { kind: "expired" } } });

		for (let i = 0; i < 8; i++) {
			const newer = await appliedLook(h);
			await h.runtime.controller.dispatch({ kind: "action", action: newer.id, state: { kind: "terminal", id: newer.id, action: newer, outcome: { kind: "expired" } } });
		}

		expect(h.runtime.state.control.applied.some((input) => input.action === evicted.id)).toBe(false);
		await h.run(300, 50);
		await h.drive(h.runtime.apply(delayed));
		const last = inputs.at(-1);
		expect(last?.type === "input" && Array.isArray(last.content) && last.content.some((block) => block.type === "image")).toBe(false);
	});

	test("a never-applied action has no result picture, while an unknown-application notice keeps its existing latest picture", async () => {
		const h = await idleRun();
		const inputs = captureInputs(h);
		const frame = h.runtime.hub.latest();

		if (frame === null) throw new Error("the run needs its opening picture");
		const outcomes: ActionOutcome[] = [{ kind: "rejected", reason: "never-applied" }, { kind: "application-unknown", command: null }];

		for (const outcome of outcomes) {
			await h.runtime.controller.dispatch({ kind: "direct", observation: frame.observation, proposal: look });
			const held = h.runtime.state.control.pulse;

			if (held?.kind !== "proposed") throw new Error("the look should be proposed");
			await h.drive(h.runtime.dispatch({ kind: "action", action: held.action.id, state: { kind: "terminal", id: held.action.id, action: held.action, outcome } }));
			const input = inputs.at(-1);
			expect(input?.type === "input" && Array.isArray(input.content) && input.content.some((block) => block.type === "image")).toBe(outcome.kind === "application-unknown");
		}
	});

	test("terminal notices keep their urgency, rejected completions happen once, and superseded or late terminals add no completion", () => {
		const outcomes: ActionOutcome[] = [{ kind: "rejected", reason: "never-applied" }, { kind: "application-unknown", command: null }];
		const rig = new Rig().boot();

		for (const outcome of outcomes) {
			rig.send({ kind: "direct", observation: rig.observation(), proposal: look });
			const held = rig.state.control.pulse;

			if (held?.kind !== "proposed") throw new Error("the look should be proposed");
			const terminal = { kind: "action", action: held.action.id, state: { kind: "terminal", id: held.action.id, action: held.action, outcome } } as const;
			const notices = rig.send(terminal).effects.flatMap((effect) => effect.kind === "notify" ? [effect.notice] : []);
			expect(notices).toHaveLength(1);
			expect(notices[0]?.urgent).toBe(outcome.kind === "application-unknown");
			expect(notices[0]?.frame).toEqual(outcome.kind === "application-unknown" ? true : { afterAction: held.action.id });

			if (outcome.kind !== "application-unknown") expect(rig.send(terminal).effects).toEqual([]);
		}

		rig.send({ kind: "direct", observation: rig.observation(), proposal: look });
		const old = rig.state.control.pulse;
		rig.send({ kind: "direct", observation: rig.observation(), proposal: look });
		const replacement = rig.state.control.pulse;

		if (old?.kind !== "proposed" || replacement?.kind !== "proposed") throw new Error("both looks should have been proposed");
		const terminal = { kind: "action", action: old.action.id, state: { kind: "terminal", id: old.action.id, action: old.action, outcome: { kind: "superseded", by: replacement.action.id } } } as const;
		expect(rig.send(terminal).effects).toEqual([]);
		expect(rig.send({ ...terminal, state: { ...terminal.state, outcome: { kind: "expired" } } }).effects).toEqual([]);
	});
});

/** The turns the mind was given for being idle, as the session journaled them. */
const idleWakes = (journal: readonly SessionEvent[]) => journal.filter((e) => e.kind === "mind-idle");

const turnEnds = (journal: readonly SessionEvent[]) => journal.flatMap((e) => (e.kind === "turn" ? [e.at] : []));

/** A run whose mind only reads, so nothing but the idle wake can give it a turn. */
async function idleRun(options: HarnessOptions = {}): Promise<Harness> {
	const h = await Harness.create(options);
	open.push(h);
	h.agent.passive = true;
	await h.start();

	return h;
}

describe("the idle mind wakes after 30 s", () => {
	test("with nothing delegated and no event the mind gets a turn after 30 s without one, and again 30 s after that turn", async () => {
		const h = await idleRun();
		await h.run(IDLE_WAKE_MS - 1000, 50);
		const first = turnEnds(await h.runtime.controller.journal())[0]!;
		expect(h.clock.now()).toBeLessThan(first + IDLE_WAKE_MS);
		expect(idleWakes(await h.runtime.controller.journal())).toHaveLength(0);
		await h.run(IDLE_WAKE_MS, 50);
		const journal = await h.runtime.controller.journal();
		const [wake] = idleWakes(journal);
		expect(idleWakes(journal)).toHaveLength(1);
		expect(wake!.at - first).toBeGreaterThanOrEqual(IDLE_WAKE_MS);
		expect(wake!.at - first).toBeLessThan(IDLE_WAKE_MS + 500);
		const asked = h.agent.seen.map((s) => s.text).filter((text) => text.startsWith("Nothing has reached you for 30 s"));
		expect(asked).toHaveLength(1);
		expect(asked[0]).toContain("Action mode: careful.");
		expect(asked[0]).toContain("Screen: game");
		await h.run(IDLE_WAKE_MS + 2000, 50);
		const later = await h.runtime.controller.journal();
		expect(idleWakes(later)).toHaveLength(2);
		const answered = turnEnds(later).find((at) => at > wake!.at)!;
		expect(idleWakes(later)[1]!.at - answered).toBeGreaterThanOrEqual(IDLE_WAKE_MS);
		expect(h.errors).toEqual([]);
	}, 60_000);

	test("an event that reaches the mind starts the 30 s again", async () => {
		const h = await idleRun();
		await h.run(20_000, 50);
		await h.player("hello there");
		await h.run(IDLE_WAKE_MS - 1000, 50);
		expect(idleWakes(await h.runtime.controller.journal())).toHaveLength(0);
		await h.run(10_000, 50);
		const journal = await h.runtime.controller.journal();
		const [wake] = idleWakes(journal);
		expect(idleWakes(journal)).toHaveLength(1);
		const chatTurnEnd = turnEnds(journal).filter((at) => at < wake!.at).at(-1)!;
		expect(chatTurnEnd).toBeGreaterThan(20_000);
		expect(wake!.at - chatTurnEnd).toBeGreaterThanOrEqual(IDLE_WAKE_MS);
	}, 60_000);

	test("while an instruction stands the mind is not woken, and its 30 s start when the instruction is gone", async () => {
		const h = await idleRun(world("careful"));
		await h.drive(h.runtime.setInstruction("walk straight ahead", 120, null));
		await h.run(100_000, 100);
		expect(idleWakes(await h.runtime.controller.journal())).toHaveLength(0);
		await h.drive(h.runtime.stopMovement());
		const stoppedAt = h.clock.now();
		await h.run(IDLE_WAKE_MS - 1000, 100);
		expect(idleWakes(await h.runtime.controller.journal())).toHaveLength(0);
		await h.run(2000, 100);
		const [wake] = idleWakes(await h.runtime.controller.journal());
		expect(wake!.at - stoppedAt).toBeGreaterThanOrEqual(IDLE_WAKE_MS - 100);
	}, 120_000);

	test("a wake is dropped when something reaches the mind between the tick that chose it and the session's decision", async () => {
		const h = await idleRun();
		const { controller } = h.runtime;
		const dispatchFrom = controller.dispatchFrom.bind(controller);
		let interrupted = false;

		controller.dispatchFrom = async (decide) => {
			const wake = decide(h.runtime.state, instant(h.clock.now()));

			if (!interrupted && wake?.kind === "mind-idle") {
				interrupted = true;
				await h.clock.sleep(5);
				h.sim.chat.arrive("alex", "hello there");
				await h.runtime.pollChat();
			}

			return dispatchFrom(decide);
		};

		await h.run(IDLE_WAKE_MS + 8000, 50);
		expect(interrupted).toBe(true);
		expect(idleWakes(await h.runtime.controller.journal())).toHaveLength(0);
		expect(h.runtime.notices.some((n) => n.notice.text.includes("hello there"))).toBe(true);
		expect(h.errors).toEqual([]);
	}, 60_000);

	test("nothing is delegated only when no instruction, input or controller holds the input", () => {
		const rig = new Rig().boot();
		expect(nothingDelegated(rig.state)).toBe(true);
		rig.instruct();
		expect(nothingDelegated(rig.state)).toBe(false);
		const inventory = new Rig().boot().signal({ kind: "screen", value: "inventory" }, { ...initialScreen(), kind: "inventory", title: "Inventory" });
		expect(inventory.state.control.owner).toBe("gui");
		expect(nothingDelegated(inventory.state)).toBe(false);
		const stopped = new Rig().boot();
		stopped.send({ kind: "operator", command: { kind: "stop", id: commandId("c1") } });
		expect(nothingDelegated(stopped.state)).toBe(false);
	});

	test("for any schedule of instructions, stops and chat, no wake comes while something is delegated or less than 30 s after the last, and a quiet agent is woken", async () => {
		const OPS = ["wait", "instruct", "stop", "chat"] as const;
		let wakes = 0;

		await hegel.testAsync(
			async (tc) => {
				const h = await idleRun(world("careful"));
				const ops = tc.draw(gs.arrays(gs.tuples(gs.sampledFrom(OPS), gs.integers({ minValue: 1, maxValue: 90 })), { maxSize: 8 }));

				for (const [op, seconds] of ops) {
					if (op === "instruct") await h.drive(h.runtime.setInstruction("walk straight ahead", Math.max(3, seconds), null));
					else if (op === "stop") await h.drive(h.runtime.stopMovement());
					else if (op === "chat") await h.player("hello there");
					await h.run(seconds * 1000, 250);
				}

				await h.drive(h.runtime.stopMovement());
				const quietFrom = h.clock.now();
				await h.run(3000, 250);
				await h.run(IDLE_WAKE_MS + 5000, 250);
				const journal = await h.runtime.controller.journal();
				let state = initialSession(SESSION_ID, SIM_PROFILE);
				let last = Number.NEGATIVE_INFINITY;
				let lastTurnEnd = Number.NEGATIVE_INFINITY;

				for (const e of journal) {
					if (e.kind === "turn") lastTurnEnd = e.at;

					if (e.kind === "mind-idle") {
						wakes += 1;
						expect(state.control.instruction === null && state.control.owner === "none" && liveActions(state.control).length === 0).toBe(true);
						expect(e.at - last).toBeGreaterThanOrEqual(IDLE_WAKE_MS);
						expect(e.at - lastTurnEnd).toBeGreaterThanOrEqual(IDLE_WAKE_MS - 100);
						last = e.at;
					}

					state = reduce(state, e).state;
				}

				expect(idleWakes(journal).filter((e) => e.at > quietFrom)).not.toHaveLength(0);
				await h.finish();
				open.splice(open.indexOf(h), 1);
			},
			{ testCases: 15 },
		);

		expect(wakes).toBeGreaterThan(0);
	}, 300_000);
});

/** A mind that asks to reconsider after `seconds` when the game starts and only reads after that. */
function mindThatReconsiders(h: Harness, seconds: number) {
	const next = async (context: TranscriptContext): Promise<AssistantMessage> => {
		h.faux.appendResponses([next]);
		await h.clock.sleep(300);
		const last = context.messages.at(-1);

		if (last?.role === "toolResult") return fauxAssistantMessage(fauxText("Okay."));

		if (userText(last).startsWith("The game has started")) return fauxAssistantMessage([fauxText("Planning."), fauxToolCall("reconsider", { seconds })], { stopReason: "toolUse" });

		return fauxAssistantMessage(fauxText("Nothing to do."));
	};

	h.faux.setResponses([next]);
}

async function reconsiderRun(seconds: number): Promise<Harness> {
	const h = await Harness.create();
	open.push(h);
	mindThatReconsiders(h, seconds);
	await h.start();

	return h;
}

describe("the mind schedules its own reconsideration", () => {
	test("a wake the mind scheduled for 10 s comes 10 s after its turn, not 30, and says so; the next wake is the usual 30 s", async () => {
		const h = await reconsiderRun(10);
		await h.run(9000, 50);
		expect(idleWakes(await h.runtime.controller.journal())).toHaveLength(0);
		await h.run(3000, 50);
		const journal = await h.runtime.controller.journal();
		const [wake] = idleWakes(journal);
		expect(idleWakes(journal)).toHaveLength(1);
		expect(wake).toMatchObject({ idleMs: 10_000, scheduled: true });
		const turnEnd = turnEnds(journal).filter((at) => at < wake!.at).at(-1)!;
		expect(wake!.at - turnEnd).toBeGreaterThanOrEqual(10_000 - 100);
		expect(wake!.at - turnEnd).toBeLessThan(10_500);
		expect(h.runtime.notices.map((n) => n.notice.text).find((text) => text.startsWith("You asked to reconsider after 10 s."))).toBeDefined();
		await h.run(IDLE_WAKE_MS + 2000, 50);
		const [, second] = idleWakes(await h.runtime.controller.journal());
		expect(second).toMatchObject({ idleMs: IDLE_WAKE_MS, scheduled: false });
	}, 60_000);

	test("a wake scheduled for 60 s does not come at 30 s", async () => {
		const h = await reconsiderRun(60);
		await h.run(45_000, 50);
		expect(idleWakes(await h.runtime.controller.journal())).toHaveLength(0);
		await h.run(20_000, 50);
		expect(idleWakes(await h.runtime.controller.journal())).toHaveLength(1);
	}, 60_000);

	test("an event that reaches the mind clears the schedule, so the usual 30 s count from its turn", async () => {
		const h = await reconsiderRun(60);
		await h.run(20_000, 50);
		await h.player("hello there");
		await h.run(IDLE_WAKE_MS + 2000, 50);
		const journal = await h.runtime.controller.journal();
		const [wake] = idleWakes(journal);
		expect(idleWakes(journal)).toHaveLength(1);
		expect(wake).toMatchObject({ idleMs: IDLE_WAKE_MS, scheduled: false });
		expect(wake!.at).toBeLessThan(60_000);
	}, 60_000);

	test("it is a blocking tool and takes 5 to 300 whole seconds", async () => {
		const { Result } = await import("better-result");
		const ok = async () => Result.ok("");
		const tool = agentTools({ setInstruction: ok, stopMovement: ok, switchMode: ok, direct: ok, handOffToGui: ok, notes: ok, recall: ok, say: ok, reconsider: ok }).find((candidate) => candidate.name === "reconsider");
		expect(tool).toMatchObject({ kind: "blocking" });
		expect([4, 5, 300, 301, 7.5].map((seconds) => Value.Check(tool!.parameters, { seconds }))).toEqual([false, true, true, false, false]);
	});

	test("for any wait the mind chooses, a quiet agent is woken after that wait and not before, and the wake says it was asked for", async () => {
		await hegel.testAsync(
			async (tc) => {
				const seconds = tc.draw(gs.integers({ minValue: 5, maxValue: 300 }));
				const h = await reconsiderRun(seconds);
				await h.run(seconds * 1000 - 1500, 500);
				expect(idleWakes(await h.runtime.controller.journal())).toHaveLength(0);
				await h.run(3000, 100);
				const journal = await h.runtime.controller.journal();
				const [wake] = idleWakes(journal);
				expect(wake).toMatchObject({ idleMs: seconds * 1000, scheduled: true });
				expect(wake!.at - turnEnds(journal)[1]!).toBeGreaterThanOrEqual(seconds * 1000 - 100);
				await h.finish();
				open.splice(open.indexOf(h), 1);
			},
			{ testCases: 20 },
		);
	}, 300_000);
});

describe("the interact tool", () => {
	test("holds up to 5000 ms, long enough to break a log by hand, and takes only its listed durations", async () => {
		const { Result } = await import("better-result");
		const ok = async () => Result.ok("");
		const tool = agentTools({ setInstruction: ok, stopMovement: ok, switchMode: ok, direct: ok, handOffToGui: ok, notes: ok, recall: ok, say: ok, reconsider: ok }).find((candidate) => candidate.name === "interact");
		expect([250, 2000, 3000, 5000, 5001].map((ms) => Value.Check(tool!.parameters, { button: "attack", ms }))).toEqual([true, true, false, true, false]);
	});
});
