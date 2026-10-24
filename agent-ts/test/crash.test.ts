import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { context, SnapshotDoc } from "../src/controller.ts";
import { journalLines, searchJournal } from "../src/journal.ts";
import type { AgentSession } from "../../sandbox/src/bridge/domain.ts";
import { initialSession, replay } from "../src/reduce.ts";
import { checkBridgeLog } from "../../sandbox/test/sim/game-sim.ts";
import { Harness, SESSION_ID, SIM_PROFILE } from "../src/sim/harness.ts";

const CHILD = join(import.meta.dir, "fixtures", "agent-child.ts");

const open: Harness[] = [];

const scratch = () => mkdtempSync(join(tmpdir(), "agent-crash-"));

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

/** The outcome of every action that ended, in journal order. */
const outcomes = async (h: Harness): Promise<[string, string, string][]> =>
	(await h.runtime.controller.journal()).flatMap((e): [string, string, string][] => (e.kind === "action" && e.state.kind === "terminal" ? [[e.state.id, e.state.outcome.kind, e.state.outcome.kind === "rejected" ? e.state.outcome.reason : ""]] : []));

describe("a crash and a restart", () => {
	test("a crash before the bridge saw the command: the restart finds it never applied and does not repeat it", async () => {
		const h = await Harness.create({ file: join(scratch(), "a.sqlite") });
		open.push(h);
		await h.start();
		await h.run(3000);
		h.agent.passive = true;
		await h.drive(h.runtime.stopMovement());
		await h.run(4000);
		h.sim.faults.extraTransportMs = 500;
		const reply = await h.drive(h.runtime.direct({ kind: "tap", key: "inventory" }, "open the inventory"));
		expect(reply.isOk()).toBe(true);
		const live = h.runtime.state.control.pulse;

		if (live === null || live.kind === "terminal") throw new Error("an action should be live");
		const id = live.action.id;
		await h.crash();
		h.sim.faults.extraTransportMs = 0;
		await h.restart();
		await h.run(500);
		const ended = (await outcomes(h)).filter((o) => o[0] === id);
		expect(ended.at(-1)).toEqual([id, "rejected", "never-applied"]);
		expect(h.world.taps).toEqual([]);
		expect(h.runtime.notices.some((n) => n.notice.text.startsWith("You were restarted"))).toBe(true);
		expect(h.runtime.state.bootCount).toBe(2);
	});

	test("a crash after the bridge applied it: the restart finds it ran, and the key was pressed once", async () => {
		const h = await Harness.create({ file: join(scratch(), "b.sqlite") });
		open.push(h);
		await h.start();
		await h.run(3000);
		h.agent.passive = true;
		await h.drive(h.runtime.stopMovement());
		await h.run(4000);
		await h.drive(h.runtime.direct({ kind: "tap", key: "inventory" }, "open the inventory"));
		const live = h.runtime.state.control.pulse;

		if (live === null || live.kind === "terminal") throw new Error("an action should be live");
		const id = live.action.id;

		for (let waited = 0; waited < 200 && h.world.taps.length === 0; waited += 10) await h.run(10, 10);
		expect(h.world.taps).toEqual(["inventory"]);
		await h.crash();
		await h.restart();
		await h.run(500);
		const ended = (await outcomes(h)).filter((o) => o[0] === id);
		expect(ended.at(-1)?.[1]).toBe("expired");
		expect(h.world.taps.filter((t) => t === "inventory")).toHaveLength(1);
		expect(checkBridgeLog(h.sim, 120)).toEqual([]);
	});

	test("the keys are released by the bridge's own lease when the agent dies mid-move", async () => {
		const h = await Harness.create({ file: join(scratch(), "c.sqlite") });
		open.push(h);
		await h.start();
		await h.run(2500);
		await h.crash();
		await h.run(600);
		expect(h.sim.heldKeys).toEqual([]);
		expect(checkBridgeLog(h.sim, 120)).toEqual([]);
	});

	test("kill -9 mid-run: a new process on the same file replays the journal, keeps the player's message and the notes, and plays on", async () => {
		const dir = scratch();
		const store = join(dir, "agent.sqlite");
		const progress = join(dir, "progress.txt");
		const spawn = (mode: string) => Bun.spawn(["bun", CHILD, mode, store, progress], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const first = spawn("first");
		const errors = new Response(first.stderr).text();
		const started = Date.now();

		while (!existsSync(progress) || !readFileSync(progress, "utf8").includes("READY")) {
			if (Date.now() - started > 40_000) {
				first.kill("SIGKILL");
				throw new Error(`the first process never got ready: ${await errors}`);
			}

			await Bun.sleep(20);
		}

		first.kill("SIGKILL");
		await first.exited;
		const ready = Number(/READY (\d+)/.exec(readFileSync(progress, "utf8"))?.[1]);

		const second = spawn("second");
		const [out, err] = await Promise.all([new Response(second.stdout).text(), new Response(second.stderr).text(), second.exited]);
		const done = /DONE (.*)/.exec(readFileSync(progress, "utf8"));

		if (done === null) throw new Error(`the second process did not finish: ${out} ${err}`);
		const result = Value.Parse(Type.Object({ cursor: Type.Number(), claims: Type.Number(), wood: Type.Number() }), JSON.parse(done[1] ?? "{}"));
		expect(result.cursor).toBeGreaterThan(ready);

		const h = await Harness.create({ file: store });
		open.push(h);
		const journal = await h.runtime.controller.journal();
		expect(journal.map((e) => Number(e.id))).toEqual(journal.map((_, i) => i + 1));
		expect(journal.filter((e) => e.kind === "boot")).toHaveLength(2);
		const secondBoot = journal.findIndex((e, i) => e.kind === "boot" && journal.slice(0, i).some((before) => before.kind === "boot"));
		expect(journal.slice(0, secondBoot).some((e) => e.kind === "action")).toBe(true);
		const rebuilt = replay(initialSession(SESSION_ID, SIM_PROFILE), journal);
		expect(JSON.stringify(h.runtime.state)).toBe(JSON.stringify(rebuilt));
		expect(searchJournal(journalLines(journal), "chest labelled wood", 3).join("\n")).toContain('alex wrote in chat: "KEEP the chest labelled WOOD, and tell me when it is full"');
		expect(h.runtime.state.notes.text).not.toBeNull();
		expect(h.runtime.state.bootCount).toBe(2);
		expect(journal.slice(secondBoot).some((e) => e.kind === "instruction" || e.kind === "say" || e.kind === "action")).toBe(true);
	}, 90_000);
});

/** The session as a snapshot of the code before the hold and pulse slots wrote it: one action, no action mode, no instinct request, no failure report, no mind actions or review damage waiting for the controller, and the held claim of the second look. */
const withoutNewFields = (s: AgentSession): JsonObject => {
	const { hold: _hold, pulse: _pulse, actionMode: _mode, instruction, ...control } = s.control;
	const { instinct: _instinct, ...inflight } = s.inflight;
	const { pendingMindActions: _waiting, pendingReviewDamage: _review, ...oldInstruction } = instruction ?? { pendingMindActions: [], pendingReviewDamage: null };

	// SAFETY: a session is plain data, so its JSON round trip is a JsonObject.
	return JSON.parse(JSON.stringify({ ...s, claimCheck: null, control: { ...control, action: null, instruction: instruction === null ? null : oldInstruction }, inflight, failures: { calls: s.failures.calls } })) as JsonObject;
};

describe("a snapshot written before the hold and pulse slots, the action mode and the failure report", () => {
	test("an instruction in it loads with no mind action and no review damage waiting for the controller", async () => {
		const file = join(scratch(), "old-instruction.sqlite");
		const h = await Harness.create({ file });
		open.push(h);
		await h.start();

		for (let i = 0; i < 200 && h.runtime.state.control.instruction === null; i++) await h.run(50, 50);
		expect(h.runtime.state.control.instruction).not.toBeNull();
		await h.runtime.controller.checkpoint();

		await h.runtime.controller.root.commit(async (tx) => {
			const doc = await tx.doc(SnapshotDoc, h.runtime.controller.root.id);
			doc.session = withoutNewFields(h.runtime.state);
		}, context);

		await h.crash();
		const reopened = await Harness.create({ file });
		open.push(reopened);
		expect(reopened.runtime.state.control.instruction?.pendingMindActions).toEqual([]);
		expect(reopened.runtime.state.control.instruction?.pendingReviewDamage).toBeNull();
	});

	test("loads with those fields filled in as a careful run with nothing held, and the run goes on", async () => {
		const h = await Harness.create({ file: join(scratch(), "old.sqlite") });
		open.push(h);
		await h.start();
		await h.run(3000);
		await h.runtime.controller.checkpoint();

		await h.runtime.controller.root.commit(async (tx) => {
			const doc = await tx.doc(SnapshotDoc, h.runtime.controller.root.id);
			doc.session = withoutNewFields(h.runtime.state);
		}, context);

		await h.crash();
		await h.restart();
		await h.run(4000);
		expect(h.runtime.state.control).toMatchObject({ actionMode: "careful" });
		expect(h.runtime.state.control.hold).not.toBeUndefined();
		expect(h.runtime.state.inflight.instinct).toBeNull();
		expect(h.runtime.state.failures.reported).toBe(false);
		expect(h.runtime.state).not.toHaveProperty("claimCheck");
		expect(h.movement.calls).toBeGreaterThan(0);
	});
});
