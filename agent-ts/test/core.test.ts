import { describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import { Type } from "@earendil-works/pi-ai";
import fc from "fast-check";
import { admit } from "../src/admit.ts";
import { degrees, type VisualSignal } from "../src/domain.ts";
import { agentTools } from "../src/agent-tools.ts";
import { buildSummary, isBusy, DEFAULT_COMPACTION, shouldCompactEarly, SUMMARY_MARK } from "../src/compaction.ts";
import { DeadlineExceeded, VirtualClock } from "../src/clock.ts";
import { bridgeInstant, commandId, instant, messageId, parseBlock, parseId, parseText, visualAnchorId } from "../src/ids.ts";
import { describeEvent, journalLines, searchJournal } from "../src/journal.ts";
import { DEFAULT_REDUCE, initialSession, replay } from "../src/reduce.ts";
import { initialScreen, parseScreenState, renderScreenState, type ScreenState } from "../src/screen.ts";
import { executor, limitImages, register, type AgentTool } from "../src/tools.ts";
import { HEIGHT_GRID_LABEL } from "../src/height-grid.ts";
import { ALL_CAPS, BOOT, gameScreen, move, pictures, profile, Rig, SESSION, t } from "./support.ts";

const msg = (id: string, body: string) => ({ kind: "message", message: { id: messageId(id), text: t(body) } }) as const;

const inventory = (patch: Partial<ScreenState> = {}): ScreenState => gameScreen({ kind: "inventory", title: "Inventory", ...patch });

const damage = { kind: "damage", from: 20, to: 14 } as const;

describe("the clock never hangs a run", () => {
	test("awaiting a sleep that nothing advances is caught by `until`, not left to spin", async () => {
		const clock = new VirtualClock(0);
		await expect(clock.until(clock.sleep(10_000_000), 1000)).rejects.toBeInstanceOf(DeadlineExceeded);
	});

	test("a clock refuses to run past its own virtual and real limits", async () => {
		const virtual = new VirtualClock(0, { virtualMs: 1000, wallMs: 60_000, timers: 1000 });
		await expect(virtual.advance(5000)).rejects.toBeInstanceOf(DeadlineExceeded);
		const storm = new VirtualClock(0, { virtualMs: 1e9, wallMs: 60_000, timers: 50 });

		const forever = async () => {
			for (;;) await storm.sleep(1);
		};

		void forever();
		await expect(storm.advance(10_000)).rejects.toBeInstanceOf(DeadlineExceeded);
	});

	test("timers fire in order and work awaited on them runs between", async () => {
		const clock = new VirtualClock(0);
		const order: number[] = [];
		void clock.sleep(30).then(() => order.push(30));
		void clock.sleep(10).then(() => order.push(10));
		await clock.advance(50);
		expect(order).toEqual([10, 30]);
		expect(clock.now()).toBe(50);
	});
});

describe("parsing at the boundary", () => {
	test("parsed text is never longer than its bound and has no control characters", () => {
		fc.assert(
			fc.property(fc.string(), fc.integer({ min: 5, max: 400 }), (raw, max) => {
				const parsed = parseText("t", raw, max);

				if (parsed.isErr()) return raw.replace(/[\s\p{Cc}]+/gu, "") === "";

				return parsed.value.length <= max && !/\p{Cc}/u.test(parsed.value) && parsed.value === parsed.value.trim();
			}),
		);
	});

	test("ids are short and plain, and anything else is an error", () => {
		expect(parseId("id", "msg-12").isOk()).toBe(true);

		for (const bad of ["", "a b", "x".repeat(65), "../etc"]) expect(parseId("id", bad).isErr()).toBe(true);
	});
});

describe("the screen state is a closed type", () => {
	const good = { kind: "game", title: null, hud: { health: 20, hunger: 20, armor: 0, air: null, xpLevel: 3 }, slots: [], chat: ["lamo joined"] };

	test("a screen state with only what a screen shows parses and renders without a hotbar", () => {
		const parsed = parseScreenState(good);
		expect(parsed.isOk()).toBe(true);

		if (parsed.isOk()) expect(renderScreenState(parsed.value)).not.toMatch(/hotbar/i);
	});

	test("no forbidden field can be added at any level: coordinates, world data, distances, mob health, the hotbar", () => {
		const forbidden = ["x", "y", "z", "position", "coordinates", "pos", "yaw", "pitch", "biome", "seed", "hotbar", "selectedSlot", "distance", "mobHealth", "entities", "blockAt", "targetBlock", "dimension", "gameTime", "server"];
		fc.assert(
			fc.property(fc.constantFrom(...forbidden), fc.constantFrom("screen", "hud", "slot"), fc.integer({ min: -1000, max: 1000 }), (key, level, value) => {
				const extra = { [key]: value };
				const forbiddenField = { ...good, ...extra };
				const forbiddenInHud = { ...good, hud: { ...good.hud, ...extra } };
				const forbiddenInSlot = { ...good, kind: "inventory", slots: [{ slot: 0, item: "Oak Log", count: 1, tooltip: null, ...extra }] };
				const raw = level === "screen" ? forbiddenField : level === "hud" ? forbiddenInHud : forbiddenInSlot;

				return parseScreenState(raw).isErr();
			}),
		);
	});

	test("slots show only while an inventory or container is open", () => {
		const slots = [{ slot: 0, item: "Oak Log", count: 4, tooltip: "Oak Log" }];
		expect(parseScreenState({ ...good, slots }).isErr()).toBe(true);
		expect(parseScreenState({ ...good, kind: "inventory", title: "Inventory", slots }).isOk()).toBe(true);
	});

	test("the type itself has no place for a hotbar or a position", () => {
		// @ts-expect-error a screen state has no hotbar
		const withHotbar: ScreenState = { ...initialScreen(), hotbar: [] };
		// @ts-expect-error a screen state has no coordinates
		const withPosition: ScreenState = { ...initialScreen(), x: 1 };
		expect([withHotbar, withPosition]).toHaveLength(2);
	});
});

describe("tools", () => {
	test("a blocking tool cannot say it touches the game", () => {
		const params = Type.Object({});
		const fine: AgentTool<typeof params> = { kind: "blocking", replay: "safe", name: "n", description: "d", parameters: params, run: async () => (await import("better-result")).Result.ok("ok") };
		// @ts-expect-error blocking tools never touch the game
		const bad: AgentTool<typeof params> = { ...fine, touchesGame: true };
		expect([fine, bad]).toHaveLength(2);
	});

	test("the look tool says which way pitch turns, the way the bridge applies it (mod/README.md: positive pitch looks down)", () => {
		const unused = async () => (await import("better-result")).Result.ok("");
		const host = { setInstruction: unused, stopMovement: unused, direct: unused, handOffToGui: unused, notes: unused, recall: unused, say: unused };
		const look = agentTools(host).find((tool) => tool.name === "look");
		expect(look?.description).toContain("Positive pitch looks down, negative up");
		expect(JSON.stringify(look?.parameters)).toContain("positive looks down");
	});

	test("an async tool ends its turn once started; a blocking one does not", async () => {
		const { Result } = await import("better-result");
		const params = Type.Object({});
		const started: AgentTool<typeof params> = { kind: "async", touchesGame: true, name: "a", description: "d", parameters: params, start: async () => Result.ok("Running.") };
		const quick: AgentTool<typeof params> = { kind: "blocking", replay: "safe", name: "b", description: "d", parameters: params, run: async () => Result.ok("done") };
		expect((await executor(started)({})).control).toEqual({ terminate: true });
		expect((await executor(quick)({})).control).toBeUndefined();
		expect(register(started).replay).toBe("unsafe");
		expect(register(quick).replay).toBe("safe");
	});

	test("old pictures become a line of text before any text is dropped, and the newest are kept", () => {
		const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
		const user = (n: number): Message => ({ role: "user", content: [{ type: "text", text: `event ${n}` }, image], timestamp: n });
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 0, max: 6 }), (count, keep) => {
				const messages = Array.from({ length: count }, (_, i) => user(i));
				const limited = limitImages(messages, keep);
				const texts = limited.every((m, i) => m.role === "user" && Array.isArray(m.content) && m.content.some((b) => b.type === "text" && b.text.startsWith(`event ${i}`)));
				const newestKept = limited.slice(Math.max(0, count - keep)).every((m) => pictures([m]) === 1);

				return pictures(limited) === Math.min(count, keep) && texts && newestKept;
			}),
		);
	});

	test("a height grid stays exactly as long as the picture it came with", () => {
		const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
		const grid = { type: "text" as const, text: `${HEIGHT_GRID_LABEL}far left: 0 0 0 0 ?` };
		const user = (n: number): Message => ({ role: "user", content: [{ type: "text", text: `event ${n}` }, image, grid], timestamp: n });
		const grids = (messages: readonly Message[]) => messages.filter((m) => m.role === "user" && Array.isArray(m.content) && m.content.includes(grid)).length;
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 0, max: 6 }), (count, keep) => {
				const limited = limitImages(Array.from({ length: count }, (_, i) => user(i)), keep);
				const eachWithItsPicture = limited.every((m) => m.role !== "user" || !Array.isArray(m.content) || m.content.includes(grid) === m.content.includes(image));

				return grids(limited) === pictures(limited) && eachWithItsPicture;
			}),
		);
	});
});

describe("reduce", () => {
	test("a death clears the instruction, marks the mode, and tells the agent what was seen", () => {
		const rig = new Rig().boot().instruct();
		expect(rig.state.control.instruction).not.toBeNull();
		rig.advance(500).signal({ kind: "death", seen: t("the chat says lamo was slain by a zombie") });
		expect(rig.state.mode).toBe("recovering");
		expect(rig.state.control.instruction).toBeNull();
		const notice = rig.effects.filter((e) => e.kind === "notify").at(-1);
		expect(notice?.kind === "notify" && notice.notice.urgent && notice.notice.text.includes("lamo was slain")).toBe(true);
	});

	test("damage stops nothing: no revoke, the instruction and safety revision stay, and a reply in flight is still accepted", () => {
		const rig = new Rig().boot().instruct();
		const started = rig.start();
		const { instruction, fence } = rig.state.control;
		const { safetyRevision } = rig.state;
		rig.effects.length = 0;
		rig.advance(100).signal(damage);
		expect(rig.effects.some((e) => e.kind === "revoke" || e.kind === "abort-decisions")).toBe(false);
		expect(rig.state.safetyRevision).toBe(safetyRevision);
		expect(rig.state.control.fence).toBe(fence);
		expect(rig.state.control.instruction?.revision).toBe(instruction?.revision);
		rig.returned(started, move());
		expect(rig.effects.some((e) => e.kind === "start-action")).toBe(true);
		expect(rig.state.control.action?.kind).toBe("proposed");
	});

	test("damage tells the mind urgently, with from and to and no claim that anything was stopped", () => {
		const rig = new Rig().boot().instruct();
		rig.effects.length = 0;
		rig.signal(damage);
		const notice = rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice] : []));
		expect(notice).toHaveLength(1);
		expect(notice[0]!.urgent).toBe(true);
		expect(notice[0]!.text).toContain("Your health dropped from 20 to 14.");
		expect(notice[0]!.text).not.toMatch(/I stopped|cleared your movement instruction/);
		expect(notice[0]!.text).toContain("instruction stands");
	});

	test("with no movement instruction the damage notice does not say one stands or that movement is told", () => {
		const rig = new Rig().boot();
		rig.effects.length = 0;
		rig.signal(damage);
		const notice = rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice] : []));
		expect(notice).toHaveLength(1);
		expect(notice[0]!.text).not.toMatch(/instruction stands|movement controller is told/);
	});

	test("the movement controller is told of every drop since its last request, from the first health to the last, and once", () => {
		fc.assert(
			fc.property(fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 5 }), (losses) => {
				const rig = new Rig().boot().instruct();
				let health = 20;

				for (const loss of losses) {
					rig.signal({ kind: "damage", from: health, to: health - loss });
					health -= loss;
				}

				if (rig.state.control.instruction?.pendingDamage?.from !== 20 || rig.state.control.instruction.pendingDamage.to !== health) return false;
				rig.start("gui");

				if (rig.state.control.instruction?.pendingDamage === null) return false;
				rig.start("movement");

				return rig.state.control.instruction?.pendingDamage === null;
			}),
		);
	});

	test("a drop belongs to the instruction it happened under: a new instruction starts with none, and with no instruction nothing is kept", () => {
		const rig = new Rig().boot().signal(damage);
		expect(rig.state.control.instruction).toBeNull();
		rig.instruct();
		expect(rig.state.control.instruction?.pendingDamage).toBeNull();
		rig.signal(damage).instruct("walk to the door");
		expect(rig.state.control.instruction?.pendingDamage).toBeNull();
	});

	test("the opening message begins the first boot notice and no later one; a message after the boot is its own urgent notice", () => {
		const rig = new Rig();
		rig.boot(ALL_CAPS, "walk to the oak tree");
		const notices = rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice] : []));
		expect(notices).toHaveLength(1);
		expect(notices[0]!.text).toStartWith("walk to the oak tree\n\nThe game has started");
		expect(notices[0]!.frame).toBe(true);
		rig.boot(ALL_CAPS, "walk to the oak tree");
		expect(rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice.text] : [])).filter((text) => text.includes("oak tree"))).toHaveLength(1);
		rig.send(msg("later", "come back"));
		const later = rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice] : [])).at(-1);
		expect(later?.urgent && later.text.includes('"come back"')).toBe(true);
	});

	test("a boot from a journal written before the opening message existed has no opening in its notice", () => {
		const rig = new Rig();
		rig.send({ kind: "boot", boot: BOOT, capabilities: ALL_CAPS, bridge: null });
		const [notice] = rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice] : []));
		expect(notice?.text).toStartWith("The game has started");
		expect(describeEvent(rig.journal[0]!)).toEqual(["the program started"]);
	});

	test("a claim waits for a second look: the first is held with a new picture, a repeat 1 to 60 s later is said and recorded", () => {
		const said = (rig: Rig) => rig.effects.filter((e) => e.kind === "say" || e.kind === "claim").map((e) => e.kind);
		const rig = new Rig().boot();
		rig.effects.length = 0;
		rig.send({ kind: "say", text: t("I am at the gold block"), claim: true });
		expect(said(rig)).toEqual([]);
		const check = rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice] : [])).at(-1);
		expect(check?.frame === true && check.text.startsWith('You claimed: "I am at the gold block"')).toBe(true);
		rig.advance(300).send({ kind: "say", text: t("I am at the gold block"), claim: true });
		expect(said(rig)).toEqual([]);
		rig.advance(2500).send({ kind: "say", text: t("I am at the gold block"), claim: true });
		expect(said(rig)).toEqual(["say", "claim"]);
		expect(rig.state.claims).toHaveLength(1);
		expect(rig.state.claimCheck).toBeNull();
		rig.send({ kind: "say", text: t("hello"), claim: false });
		expect(said(rig)).toEqual(["say", "claim", "say"]);
		rig.send({ kind: "say", text: t("done again"), claim: true });
		rig.advance(61_000).send({ kind: "say", text: t("done again"), claim: true });
		expect(rig.state.claims).toHaveLength(1);
		const unchecked = new Rig({ ...DEFAULT_REDUCE, claimCheck: null }).boot();
		unchecked.send({ kind: "say", text: t("done"), claim: true });
		expect(unchecked.state.claims).toHaveLength(1);
	});

	test("a screen refresh changes the HUD, chat and slots of the same screen, and never the screen kind", () => {
		const rig = new Rig().boot();
		rig.send({ kind: "screen", screen: { ...gameScreen(), hud: { health: 12, hunger: 9, armor: 0, air: null, xpLevel: 0 }, chat: ["hello"] } });
		expect(rig.state.screen.hud?.health).toBe(12);
		expect(rig.state.screen.chat).toEqual(["hello"]);
		rig.send({ kind: "screen", screen: { ...gameScreen(), kind: "inventory", title: "Inventory" } });
		expect(rig.state.screen.kind).toBe("game");
		expect(rig.effects.filter((e) => e.kind === "notify")).toHaveLength(1);
	});

	test("a screen opening hands the input to the GUI controller and the instruction waits", () => {
		const rig = new Rig().boot().instruct();
		rig.advance(200).signal({ kind: "screen", value: "inventory" }, inventory());
		expect(rig.state.control.owner).toBe("gui");
		expect(rig.state.control.instruction).not.toBeNull();
		const started = rig.start("gui");
		rig.advance(2000).send({ kind: "gui-finished", decision: started.decision, outcome: t("closed the inventory"), ok: true });
		rig.signal({ kind: "screen", value: "game" }, gameScreen());
		expect(rig.state.control.owner).toBe("movement");
	});

	test("the controllers never both hold the input: a GUI reply is refused while movement owns it", () => {
		const rig = new Rig().boot().instruct();
		const started = rig.start("gui");
		rig.returned(started, { intent: { kind: "tap", key: "close_screen" }, stopWhen: [], reason: t("close") });
		expect(rig.state.control.action).toBeNull();
	});

	const op = fc.oneof(
		fc.record({ k: fc.constant("movement" as const), pick: fc.integer({ min: 0, max: 3 }) }),
		fc.record({ k: fc.constant("signal" as const), pick: fc.integer({ min: 0, max: 5 }) }),
		fc.record({ k: fc.constant("message" as const), n: fc.integer({ min: 0, max: 50 }) }),
		fc.record({ k: fc.constant("instruct" as const) }),
		fc.record({ k: fc.constant("turn" as const) }),
		fc.record({ k: fc.constant("say" as const), n: fc.integer({ min: 0, max: 50 }) }),
		fc.record({ k: fc.constant("time" as const), ms: fc.integer({ min: 1, max: 5000 }) }),
		fc.record({ k: fc.constant("boot" as const) }),
	);

	test("any run of events keeps the session consistent, bounded and replayable", () => {
		fc.assert(
			fc.property(fc.array(op, { minLength: 1, maxLength: 80 }), (ops) => {
				const rig = new Rig().boot();
				let lastFence = rig.state.control.fence;

				for (const o of ops) {
					if (o.k === "time") rig.advance(o.ms);
					else if (o.k === "boot") rig.boot();
					else if (o.k === "message") rig.send(msg(`msg-${o.n}`, `please do thing ${o.n}`));
					else if (o.k === "instruct") rig.instruct();
					else if (o.k === "turn") rig.send({ kind: "turn" });
					else if (o.k === "say") rig.send({ kind: "say", text: t("ok"), claim: o.n % 3 === 0 });
					else if (o.k === "signal") {
						const signals: [VisualSignal, ScreenState][] = [
							[damage, gameScreen()],
							[{ kind: "screen", value: "inventory" }, inventory()],
							[{ kind: "screen", value: "game" }, gameScreen()],
							[{ kind: "death", seen: t("died") }, gameScreen()],
							[{ kind: "scene-change" }, gameScreen()],
							[{ kind: "tracking-lost", anchor: visualAnchorId("a") }, gameScreen()],
						];

						const [sig, screen] = signals[o.pick]!;
						rig.signal(sig, screen);
					} else {
						const started = rig.start(o.pick % 2 === 0 ? "movement" : "gui");
						rig.returned(started, o.pick % 3 === 0 ? { intent: { kind: "tap", key: "close_screen" }, stopWhen: [], reason: t("x") } : move());
					}

					const st = rig.state;

					if (st.control.fence < lastFence) return false;
					lastFence = st.control.fence;

					if (st.recent.length > 12 || Object.keys(st.frames.used).length > 16 || st.claims.length > 50) return false;

					if (st.control.owner === "movement" && st.control.instruction === null) return false;
				}

				const rebuilt = replay(initialSession(SESSION, profile), rig.journal);

				return JSON.stringify(rebuilt) === JSON.stringify(rig.state) && JSON.stringify(JSON.parse(JSON.stringify(rig.state))) === JSON.stringify(rig.state);
			}),
			{ numRuns: 300 },
		);
	});
});

describe("admission", () => {
	const at = (rig: Rig, afterMs = 0) => instant(rig.t + afterMs);

	test("a fresh move under the current instruction is admitted with the stop conditions the harness adds", () => {
		const rig = new Rig().boot().instruct();
		const started = rig.start();
		const verdict = admit(move(), started.basis, rig.state, at(rig, 300), started.decision);
		expect(verdict.isOk()).toBe(true);

		if (verdict.isOk()) expect(verdict.value.proposal.stopWhen.map((s) => s.kind)).toEqual(["screen-changed", "death"]);
	});

	test("how old the picture is never changes the verdict, and a held action runs the duration it chose", () => {
		fc.assert(
			fc.property(fc.constantFrom("movement", "gui"), fc.integer({ min: 0, max: 600_000 }), fc.integer({ min: 0, max: 600_000 }), fc.constantFrom(250, 500, 1000), (path, captureAgeMs, replyAfterMs, chosen) => {
				const rig = new Rig().boot().instruct();

				if (path === "gui") rig.signal({ kind: "screen", value: "inventory" }, inventory());
				const started = rig.start(path, captureAgeMs);
				const verdict = admit(path === "gui" ? { intent: { kind: "tap", key: "close_screen" }, stopWhen: [], reason: t("close") } : move("forward", chosen), started.basis, rig.state, at(rig, replyAfterMs), started.decision);

				const window = path === "gui" ? 1000 : chosen;

				return verdict.isOk() && verdict.value.validUntil === instant(rig.t + replyAfterMs + window);
			}),
			{ numRuns: 200 },
		);
	});

	test("a reply that is not admitted is reported with its reason", () => {
		const rig = new Rig().boot();
		const started = rig.start();
		rig.returned(started, move());
		expect(rig.effects).toContainEqual({ kind: "refused", path: "movement", proposal: move(), reason: "wrong-owner", decision: started.decision, basedOn: started.observation.id, at: instant(rig.t) });
	});

	test("a picture the session no longer holds is the one refusal about the picture", () => {
		const rig = new Rig().boot().instruct();
		const started = rig.start();
		const forgotten = { ...started.basis, observation: rig.observation().id };
		const verdict = admit(move(), forgotten, rig.state, at(rig), started.decision);
		expect(verdict.isErr() && verdict.error.reason).toBe("stale-frame");
	});

	test("a reply chosen before a move was applied may continue it but may not turn", () => {
		const rig = new Rig().boot().instruct();
		const first = rig.start();
		rig.returned(first, move());
		const proposed = rig.state.control.action;

		if (proposed?.kind !== "proposed") throw new Error("the first action should be proposed");
		const before = rig.start();
		rig.advance(100);
		rig.send({ kind: "action", action: proposed.action.id, state: { kind: "running", action: proposed.action, command: commandId("c1"), appliedAt: bridgeInstant(1), appliedLocal: instant(rig.t) } });
		const turn = { intent: { kind: "look", yaw: degrees(-45), pitch: degrees(0), overMs: 0 }, stopWhen: [], reason: t("turn") } as const;
		expect(admit(turn, before.basis, rig.state, at(rig), before.decision).isErr()).toBe(true);
		expect(admit(move(), before.basis, rig.state, at(rig), before.decision).isOk()).toBe(true);
		expect(admit(move("left"), before.basis, rig.state, at(rig), before.decision).isErr()).toBe(true);
	});

	test("input is refused on a screen where it means nothing", () => {
		const rig = new Rig().boot().instruct();
		rig.signal({ kind: "screen", value: "inventory" }, inventory());
		const direct = rig.start("movement");
		expect(admit(move(), { ...direct.basis, path: "direct" }, rig.state, at(rig), null).isErr()).toBe(true);
	});
});

describe("notes, reminders and compaction pieces", () => {
	test("the reminder is a copy of the notes, word for word, and never lists a message", () => {
		const rig = new Rig({ ...DEFAULT_REDUCE, reminderEvery: 1 }).boot();
		rig.send(msg("msg-1", "Please bring me three torches, before night."));
		rig.send({ kind: "notes", text: parseBlock("notes", "Doing: wood.\nCome back: base. Failed: bridge.", 6000).unwrap("notes") });
		rig.effects.length = 0;
		rig.send({ kind: "turn" });
		const reminders = rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice.text] : []));
		expect(reminders).toEqual(["A reminder of what you are keeping track of.\nYour notes (revision 1), unchanged:\nDoing: wood.\nCome back: base. Failed: bridge."]);
	});

	test("a reminder arrives every N turns, not on ordinary turns, and 0 turns it off", () => {
		const reminders = (every: number, turns: number) => {
			const rig = new Rig({ ...DEFAULT_REDUCE, reminderEvery: every }).boot();
			rig.send({ kind: "notes", text: t("the chest is at the base") });
			rig.effects.length = 0;

			for (let i = 0; i < turns; i++) rig.send({ kind: "turn" });

			return rig.effects.filter((e) => e.kind === "notify" && e.notice.text.startsWith("A reminder")).length;
		};

		expect(reminders(5, 4)).toBe(0);
		expect(reminders(5, 5)).toBe(1);
		expect(reminders(5, 23)).toBe(4);
		expect(reminders(0, 100)).toBe(0);
	});

	test("any message reaches the agent as exactly one urgent notice that quotes it, and changes nothing else", () => {
		fc.assert(
			fc.property(fc.string({ minLength: 1, maxLength: 200 }), (body) => {
				const rig = new Rig().boot().instruct();
				const before = { ...rig.state, cursor: 0 };
				rig.effects.length = 0;
				rig.send({ kind: "message", message: { id: messageId("m"), text: t(body) } });
				const notices = rig.effects.flatMap((e) => (e.kind === "notify" ? [e.notice] : []));

				return rig.effects.length === 1 && notices[0]?.urgent === true && notices[0].text === `A player wrote: "${t(body)}"` && JSON.stringify({ ...rig.state, cursor: 0 }) === JSON.stringify(before);
			}),
		);
	});

	test("there is nothing to remind of while the notes are empty", () => {
		const rig = new Rig({ ...DEFAULT_REDUCE, reminderEvery: 2 }).boot();
		rig.effects.length = 0;

		for (let i = 0; i < 6; i++) rig.send({ kind: "turn" });
		expect(rig.effects).toEqual([]);
	});

	test("writing notes or compacting counts as having shown them, so the count starts again", () => {
		const rig = new Rig({ ...DEFAULT_REDUCE, reminderEvery: 3 }).boot();
		rig.send({ kind: "notes", text: t("n") });
		rig.send({ kind: "turn" });
		rig.send({ kind: "turn" });
		rig.send({ kind: "compaction", tokensBefore: 10, summaryChars: 10 });
		rig.effects.length = 0;
		rig.send({ kind: "turn" });
		rig.send({ kind: "turn" });
		expect(rig.effects.filter((e) => e.kind === "notify")).toHaveLength(0);
		rig.send({ kind: "turn" });
		expect(rig.effects.filter((e) => e.kind === "notify")).toHaveLength(1);
	});

	test("a summary starts with the notes in full, then the running action and its generation", () => {
		const rig = new Rig().boot().instruct();
		rig.send(msg("msg-1", "Please keep the red door closed."));
		const notes = `Gathering wood.\n${"Door request pending. ".repeat(250).trim()}`;
		const parsed = parseBlock("notes", notes, 6000).unwrap("notes");
		expect(parsed.length).toBeGreaterThan(5000);
		rig.send({ kind: "notes", text: parsed });
		const started = rig.start();
		rig.returned(started, move());
		const summary = buildSummary(rig.state, [], instant(rig.t));
		expect(summary.startsWith(`${SUMMARY_MARK}\nYour notes (revision 1), unchanged:\n${parsed}\n`)).toBe(true);
		expect(summary).not.toContain("red door closed");
		const live = rig.state.control.action;

		if (live?.kind !== "proposed") throw new Error("an action should be live");
		expect(summary.indexOf(live.action.id)).toBeGreaterThan(parsed.length);
		expect(summary).toContain(`generation ${rig.state.control.fence}`);
	});

	test("the agent is busy while it moves, holds input, has a menu open or was just hurt", () => {
		const config = DEFAULT_COMPACTION;
		const idle = new Rig().boot();
		expect(isBusy(idle.state, instant(idle.t), config)).toBe(false);
		expect(shouldCompactEarly(idle.state, 600_000, instant(idle.t), null, config)).toBe(true);
		expect(shouldCompactEarly(idle.state, 100_000, instant(idle.t), null, config)).toBe(false);
		expect(shouldCompactEarly(idle.state, 600_000, instant(idle.t), idle.t - 1000, config)).toBe(false);
		const moving = new Rig().boot().instruct();
		expect(isBusy(moving.state, instant(moving.t), config)).toBe(true);
		const hurt = new Rig().boot().signal(damage);
		expect(isBusy(hurt.state, instant(hurt.t + 2000), config)).toBe(true);
		expect(isBusy(hurt.state, instant(hurt.t + 20_000), config)).toBe(false);
	});
});

describe("the journal as the agent reads it", () => {
	test("search returns only agent-visible lines, never evaluator data", () => {
		const rig = new Rig().boot();
		rig.send(msg("msg-1", "build a wooden hut near the river"));
		rig.send({ kind: "notes", text: t("the hut goes near the river") });
		rig.signal(damage);
		rig.send({ kind: "say", text: t("I will build the hut"), claim: false });
		const lines = journalLines(rig.journal);
		const hits = searchJournal(lines, "hut river", 10);
		expect(hits.length).toBeGreaterThanOrEqual(3);
		expect(hits[0]).toContain("a player wrote: build a wooden hut near the river");
		expect(hits.join("\n")).not.toMatch(/seed|scene_digest|rcon|telemetry/i);
		expect(searchJournal(lines, "zzzz", 5)).toEqual([]);

		for (const event of rig.journal) for (const line of describeEvent(event)) expect(line).toBeTypeOf("string");
	});
});
