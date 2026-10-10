import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { admit, DEFAULT_LIMITS } from "../../src/player/admit.ts";
import type { DecisionReply, Evidence, MemoryPatch, PlayerSession } from "../../src/player/domain.ts";
import { instant, parseText, revision, text, type MemoryId, type MessageId, type ObservationId } from "../../src/player/ids.ts";
import { applyPatch, emptyMemory, invalidate, MEMORY_MAX_ENTRIES, select } from "../../src/player/memory.ts";
import { buildPacket, cardStrategy, DRIVER_BUDGET, findEvaluatorLeaks, renderDriverText, selectMemory, threadStrategy } from "../../src/player/packet.ts";
import { HISTORY_MAX } from "../../src/player/reduce.ts";
import { parseDecisionReply, scopeOf } from "../../src/player/reply.ts";
import { initialSession, replay } from "../../src/player/reduce.ts";
import { move, profile, Rig, SESSION, t } from "./support.ts";

const evidence = (o = "o0"): Evidence => [{ kind: "pixels", observation: o as ObservationId, region: "full" }];
const draft = (body: string, kind: "landmark" | "experience" = "landmark") => ({ kind, text: text(body, 300), evidence: evidence(), activity: null, invalidatedBy: [] as const });

describe("text and ids", () => {
	test("parsed text is never longer than its bound and has no control characters", () => {
		fc.assert(
			fc.property(fc.string(), fc.integer({ min: 5, max: 400 }), (raw, max) => {
				const parsed = parseText(raw, max);
				if (parsed === null) return raw.replace(/[\s\u0000-\u001f\u007f]+/g, "") === "";
				return parsed.length <= max && !/[\u0000-\u001f\u007f]/.test(parsed) && parsed === parsed.trim();
			}),
		);
	});
});

describe("memory", () => {
	test("a patch written under an old revision is refused, and the memory is unchanged", () => {
		const first = applyPatch(emptyMemory(), revision(0), { add: [draft("shelter by the river")], supersede: [] }, "2026-10-10T10:00:00Z");
		expect(first.kind).toBe("committed");
		if (first.kind !== "committed") return;
		const stale = applyPatch(first.memory, revision(0), { add: [draft("another")], supersede: [] }, "2026-10-10T10:00:01Z");
		expect(stale).toEqual({ kind: "conflict", current: revision(1) });
	});

	test("the store never holds more than its bound, however many patches arrive", () => {
		fc.assert(
			fc.property(fc.array(fc.integer({ min: 1, max: 40 }), { minLength: 1, maxLength: 30 }), (sizes) => {
				let memory = emptyMemory();
				for (const n of sizes) {
					const patch: MemoryPatch = { add: Array.from({ length: n }, (_, i) => draft(`claim ${i} about ${n}`, i % 2 === 0 ? "experience" : "landmark")), supersede: [] };
					const result = applyPatch(memory, memory.revision, patch, "2026-10-10T10:00:00Z");
					if (result.kind !== "committed") return false;
					memory = result.memory;
					if (Object.keys(memory.entries).length > MEMORY_MAX_ENTRIES) return false;
				}
				return true;
			}),
		);
	});

	test("a selection stays inside its token budget and never offers a superseded entry", () => {
		fc.assert(
			fc.property(fc.array(fc.string({ minLength: 3, maxLength: 120 }), { minLength: 1, maxLength: 40 }), fc.integer({ min: 0, max: 400 }), fc.string(), (bodies, budget, query) => {
				const added = applyPatch(emptyMemory(), revision(0), { add: bodies.map((b) => draft(b)), supersede: [] }, "u");
				if (added.kind !== "committed") return false;
				const dead = added.added[0] as MemoryId;
				const swept = applyPatch(added.memory, added.memory.revision, { add: [], supersede: [{ id: dead, reason: text("old", 10) }] }, "u");
				if (swept.kind !== "committed") return false;
				const picked = select(swept.memory, { activity: null, text: query, recalled: [], budgetTokens: budget });
				return picked.tokens <= budget && picked.entries.every((e) => e.id !== dead);
			}),
		);
	});

	test("death makes a belongings claim uncertain and keeps its evidence", () => {
		const added = applyPatch(emptyMemory(), revision(0), { add: [{ ...draft("I left wood in the chest"), invalidatedBy: ["death"] }, draft("the river bend")], supersede: [] }, "u");
		if (added.kind !== "committed") throw new Error("patch");
		const after = invalidate(added.memory, "death");
		const states = Object.values(after.entries).map((e) => [e.text as string, e.status as string]);
		expect(states).toContainEqual(["I left wood in the chest", "uncertain"]);
		expect(states).toContainEqual(["the river bend", "current"]);
		expect(after.revision).toBe(revision(2));
	});
});

describe("reply parsing", () => {
	const rig = new Rig().boot();
	const started = rig.start();
	const packet = buildPacket({ state: rig.state, observation: started.observation, memory: selectMemory(rig.state), now: instant(rig.t) });
	const scope = scopeOf(packet);
	const parse = (value: unknown) => parseDecisionReply(JSON.stringify(value), scope);

	test("a move is parsed, and anything off the grid is refused", () => {
		expect(parse({ kind: "act", intent: { kind: "move", direction: "forward", duration_ms: 500 }, reason: "walk" })).toMatchObject({ ok: true, value: { kind: "act", action: { intent: { kind: "move", duration: 500 } } } });
		for (const bad of [{ kind: "move", direction: "forward", duration_ms: 700 }, { kind: "move", direction: "up", duration_ms: 500 }, { kind: "look", yaw_deg: 400 }, { kind: "tap", key: "drop" }]) {
			expect(parse({ kind: "act", intent: bad, reason: "x" }).ok).toBe(false);
		}
	});

	test("text that is not one JSON object fails, fenced JSON does not", () => {
		expect(parseDecisionReply("walk forward", scope).ok).toBe(false);
		expect(parseDecisionReply("[1]", scope).ok).toBe(false);
		const fenced = `\`\`\`json\n${JSON.stringify({ kind: "wait", reason: "looking", review_after_s: 5 })}\n\`\`\``;
		expect(parseDecisionReply(fenced, scope).ok).toBe(true);
	});

	test("an id the packet did not show is refused", () => {
		expect(parse({ kind: "say", text: "hi", reply_to: "msg-9" }).ok).toBe(false);
		expect(parse({ kind: "activity-update", activity: "a99", change: { kind: "resume" } }).ok).toBe(false);
		expect(parse({ kind: "reflect", memory: { supersede: [{ id: "m1", reason: "x" }] } }).ok).toBe(false);
	});

	test("random JSON never throws and never yields an invalid parse", () => {
		fc.assert(fc.property(fc.jsonValue(), (value) => {
			const result = parse(value);
			return result.ok || typeof result.error === "string";
		}));
	});
});

describe("admission", () => {
	const ready = () => {
		const rig = new Rig().boot();
		const a = rig.state.current!;
		expect(rig.state.activities[a]?.state.kind).toBe("active");
		return rig;
	};
	const admitAt = (rig: Rig, started: ReturnType<Rig["start"]>, reply: DecisionReply, afterMs = 0) =>
		admit(reply, started.basis, { session: rig.state, now: instant(rig.t + afterMs), decision: started.decision, limits: DEFAULT_LIMITS });
	const act: DecisionReply = { kind: "act", action: move(), memory: null };

	test("a fresh move on the current basis is admitted with the harness's stop conditions", () => {
		const rig = ready();
		const started = rig.start();
		const verdict = admitAt(rig, started, act, 300);
		expect(verdict.kind).toBe("admitted");
		if (verdict.kind === "admitted") expect(verdict.action?.proposal.stopWhen.map((s) => s.kind)).toEqual(["screen-changed", "hud-alert"]);
	});

	test("a safety change after the frame makes the reply stale, and so does an old frame", () => {
		const rig = ready();
		const started = rig.start();
		rig.advance(100).signal((o) => ({ kind: "hud-change", evidence: { kind: "pixels", observation: o.id, region: "full" }, suspected: "damage" }));
		expect(admitAt(rig, started, act)).toEqual({ kind: "rejected", reason: "stale-basis" });
		const slow = ready();
		const late = slow.start();
		expect(admitAt(slow, late, act, 4100)).toEqual({ kind: "rejected", reason: "stale-frame" });
		expect(admitAt(slow, late, act, 3000).kind).toBe("admitted");
	});

	test("a fast reply has a 1 s age limit and a hard deadline 1250 ms after capture", () => {
		const rig = ready();
		rig.reply(rig.start(), { kind: "intend", activity: { purpose: t("gather"), intention: t("walk to the tree"), visibleSuccess: t("tree adjacent"), origin: { kind: "self" }, interrupt: { how: "abandon", why: t("survey done") }, reviewAfterMs: 30_000 as never }, intent: { instruction: t("approach the tree"), anchor: null, allowed: ["move"], reviewAfterMs: 10_000 as never, stopWhen: [] }, commitment: null, memory: null });
		const fast = rig.start("fast", 100);
		const long: DecisionReply = { kind: "act", action: move("forward", 1000), memory: null };
		const verdict = admitAt(rig, fast, long, 200);
		expect(verdict.kind).toBe("admitted");
		if (verdict.kind === "admitted") expect(verdict.action!.validUntil).toBe(instant(rig.t - 100 + 1250));
		expect(admitAt(rig, fast, act, 950)).toEqual({ kind: "rejected", reason: "stale-frame" });
	});

	test("a reply chosen before a move was applied may continue it but may not turn", () => {
		const rig = ready();
		rig.reply(rig.start(), act);
		const proposed = rig.state.control.action;
		if (proposed?.kind !== "proposed") throw new Error("the first action should be proposed");
		const before = rig.start();
		rig.advance(100);
		rig.send({ kind: "action", action: proposed.action.id, state: { kind: "running", action: proposed.action, command: "c1" as never, appliedAt: 1 as never, appliedLocal: instant(rig.t) } });
		const turn: DecisionReply = { kind: "act", action: { intent: { kind: "look", yaw: -45 as never, pitch: 0 as never, overMs: 0 }, stopWhen: [], reason: t("turn") }, memory: null };
		expect(admitAt(rig, before, turn)).toEqual({ kind: "rejected", reason: "intervening-input" });
		expect(admitAt(rig, before, act).kind).toBe("admitted");
		expect(admitAt(rig, before, { kind: "act", action: move("left"), memory: null })).toEqual({ kind: "rejected", reason: "intervening-input" });
	});
});

describe("packets", () => {
	test("a packet stays under its token ceiling and keeps every open commitment, however much memory there is", () => {
		const rig = new Rig().boot();
		rig.send({ kind: "message", message: { id: "msg1" as MessageId, kind: "remember-request", text: t("Come back to the base before night."), at: instant(rig.t) } });
		const many = applyPatch(rig.state.memory, rig.state.memory.revision, { add: Array.from({ length: 200 }, (_, i) => draft(`landmark number ${i} ${"far ".repeat(20)}`)), supersede: [] }, "u");
		if (many.kind !== "committed") throw new Error("patch");
		const state: PlayerSession = { ...rig.state, memory: many.memory };
		const packet = buildPacket({ state, observation: rig.observation(), memory: selectMemory(state), now: instant(rig.t) });
		expect(packet.accounting.tokens).toBeLessThanOrEqual(DRIVER_BUDGET.total);
		expect(packet.commitments.map((c) => c.text)).toContain("Come back to the base before night.");
		expect(packet.accounting.omitted.memories).toBeGreaterThan(0);
		expect(renderDriverText(packet)).toContain("Come back to the base");
	});

	test("a packet holds no evaluator key or value, even when the run context is full of them", () => {
		const rig = new Rig().boot();
		const packet = buildPacket({ state: rig.state, observation: rig.observation(), memory: selectMemory(rig.state), now: instant(rig.t) });
		expect(findEvaluatorLeaks(packet)).toEqual([]);
		expect(findEvaluatorLeaks({ nested: [{ seed: 4 }] })).toEqual(["$.nested[0].seed"]);
		expect(findEvaluatorLeaks({ a: "lava_side-17" }, ["lava_side"])).toEqual(["$.a=lava_side"]);
	});
});

describe("thread context", () => {
	const talk = (rig: Rig, n: number, from = 0) => {
		for (let i = from; i < from + n; i++) rig.advance(1000).send({ kind: "message", message: { id: `msg${i}` as MessageId, kind: "message", text: t(`the owner says something number ${i}`), at: instant(rig.t) } });
	};
	const packetOf = (rig: Rig, strategy = threadStrategy()) => buildPacket({ state: rig.state, observation: rig.observation(), memory: selectMemory(rig.state, strategy), now: instant(rig.t), strategy });

	test("history is rich text in time order, and a longer history keeps the earlier lines as its prefix", () => {
		const rig = new Rig().boot();
		talk(rig, 30);
		const early = packetOf(rig);
		talk(rig, 20, 30);
		const later = packetOf(rig);
		expect(early.history.length).toBeGreaterThan(30);
		expect([...later.history].slice(0, early.history.length)).toEqual([...early.history]);
		expect(later.history.some((l) => l.includes("the owner said: the owner says something number 49"))).toBe(true);
		expect(renderDriverText(later)).toContain("What has happened, oldest first");
	});

	test("past the bound the oldest lines fold into a short period account, and the history stays bounded", () => {
		const rig = new Rig().boot();
		talk(rig, HISTORY_MAX);
		expect(rig.state.history.length).toBeLessThanOrEqual(HISTORY_MAX);
		expect(rig.state.periods.length).toBeGreaterThan(0);
		expect(rig.state.periods[0]!.text).toContain("heard");
		const packet = packetOf(rig);
		expect(packet.periods.length).toBe(rig.state.periods.length);
		expect(packet.accounting.tokens).toBeLessThanOrEqual(packet.accounting.ceiling);
	});

	test("card and thread differ only in what they carry: the card has no history and one picture", () => {
		const rig = new Rig().boot();
		rig.reply(rig.start(), { kind: "wait", reason: t("looking around"), reviewAfterMs: 5000 as never, account: t("I am getting my bearings.") });
		rig.reply(rig.start(), { kind: "wait", reason: t("still looking"), reviewAfterMs: 5000 as never });
		const card = packetOf(rig, cardStrategy());
		const thread = packetOf(rig, threadStrategy());
		expect(card.history).toHaveLength(0);
		expect(card.images).toHaveLength(1);
		expect(thread.images.length).toBeGreaterThan(1);
		expect(thread.account).toBe("I am getting my bearings.");
		expect(card.account).toBe("I am getting my bearings.");
		expect(thread.history.some((l) => l.includes("[account]"))).toBe(true);
	});
});

describe("reduce", () => {
	test("the journal replays to the same state, which is plain JSON", () => {
		const rig = new Rig().boot();
		const started = rig.start();
		rig.reply(started, { kind: "intend", activity: { purpose: t("gather wood"), intention: t("walk to the tree"), visibleSuccess: t("a tree is adjacent"), origin: { kind: "self" }, interrupt: { how: "abandon", why: t("survey done") }, reviewAfterMs: 30_000 as never }, intent: null, commitment: null, memory: null });
		rig.advance(500).signal((o) => ({ kind: "screen", evidence: { kind: "pixels", observation: o.id, region: "full" }, value: "death" }));
		const rebuilt = replay(initialSession({ id: SESSION, profile }), rig.journal);
		expect(rebuilt).toEqual(rig.state);
		expect(JSON.parse(JSON.stringify(rig.state))).toEqual(rig.state);
		expect(rig.state.mode).toBe("recovering");
		expect(rig.state.belongings.kind).toBe("uncertain");
	});

	const op = fc.oneof(
		fc.record({ k: fc.constant("reply" as const), pick: fc.integer({ min: 0, max: 5 }), driver: fc.boolean() }),
		fc.record({ k: fc.constant("signal" as const), pick: fc.integer({ min: 0, max: 5 }) }),
		fc.record({ k: fc.constant("message" as const), n: fc.integer({ min: 0, max: 1000 }) }),
		fc.record({ k: fc.constant("time" as const), ms: fc.integer({ min: 1, max: 5000 }) }),
		fc.record({ k: fc.constant("boot" as const) }),
	);

	test("any run of events keeps the session consistent, bounded and replayable", () => {
		fc.assert(
			fc.property(fc.array(op, { minLength: 1, maxLength: 60 }), (ops) => {
				const rig = new Rig().boot();
				let lastFence = rig.state.control.fence;
				for (const o of ops) {
					if (o.k === "time") rig.advance(o.ms);
					else if (o.k === "boot") rig.boot();
					else if (o.k === "message") rig.send({ kind: "message", message: { id: `msg${o.n}` as MessageId, kind: o.n % 2 === 0 ? "message" : "remember-request", text: t(`please ${o.n}`), at: instant(rig.t) } });
					else if (o.k === "signal") {
						const screens = ["play", "menu", "death", "play", "disconnect", "unknown"] as const;
						rig.signal((ob) => (o.pick % 3 === 0 ? { kind: "hud-change", evidence: { kind: "pixels", observation: ob.id, region: "full" }, suspected: "fire" } : { kind: "screen", evidence: { kind: "pixels", observation: ob.id, region: "full" }, value: screens[o.pick]! }));
					} else {
						const s = rig.start(o.driver ? "driver" : "fast");
						const replies: DecisionReply[] = [
							{ kind: "act", action: move(), memory: null },
							{ kind: "act", action: { intent: { kind: "tap", key: "respawn" }, stopWhen: [], reason: t("r") }, memory: null },
							{ kind: "wait", reason: t("look"), reviewAfterMs: 5000 as never },
							{ kind: "intend", activity: { purpose: t(`p${o.pick}`), intention: t("go"), visibleSuccess: t("done"), origin: { kind: "self" }, interrupt: { how: "suspend", why: t("w"), resumeWhen: t("later") }, reviewAfterMs: 30_000 as never }, intent: null, commitment: { kind: "standing", text: t("keep going") }, memory: { add: [draft(`note ${o.pick}`)], supersede: [] } },
							{ kind: "say", replyTo: null, text: t("hello"), commitment: null, discharge: [] },
							{ kind: "recall", query: t("wood") },
						];
						rig.reply(s, replies[o.pick]!);
					}
					const st = rig.state;
					if (st.control.fence < lastFence) return false;
					lastFence = st.control.fence;
					if (st.current !== null && !["active", "candidate-complete"].includes(st.activities[st.current]?.state.kind ?? "")) return false;
					if (st.recent.length > 12 || st.notes.length > 6 || Object.keys(st.frames.used).length > 16) return false;
					if (Object.keys(st.memory.entries).length > MEMORY_MAX_ENTRIES) return false;
				}
				const rebuilt = replay(initialSession({ id: SESSION, profile }), rig.journal);
				return JSON.stringify(rebuilt) === JSON.stringify(rig.state) && JSON.stringify(JSON.parse(JSON.stringify(rig.state))) === JSON.stringify(rig.state);
			}),
			{ numRuns: 200 },
		);
	});

	test("a revoke effect leaves no live action behind", () => {
		const rig = new Rig().boot();
		const s = rig.start();
		rig.reply(s, { kind: "act", action: move(), memory: null });
		expect(rig.state.control.action?.kind).toBe("proposed");
		rig.advance(100).signal((o) => ({ kind: "hud-change", evidence: { kind: "pixels", observation: o.id, region: "full" }, suspected: "damage" }));
		expect(rig.effects.some((e) => e.kind === "revoke")).toBe(true);
		expect(rig.state.control.action?.kind).toBe("terminal");
		expect(rig.state.control.intent).toBeNull();
	});
});
