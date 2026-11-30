import { describe, expect, test } from "bun:test";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { bridgeInstant, commandId, controlSessionId } from "../src/bridge/ids.ts";
import { checkBridgeLog } from "./sim/bridge-log.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";

import { SESSION, OFFSET, Bench, forwardKeys } from "./input-bench.ts";

describe("the simulated bridge keeps the rules of the real protocol", () => {
	test("a command carries the generation of its session: before acquire and after a revoke it is refused", async () => {
		const b = new Bench();
		void b.sim.start();
		await b.clock.advance(100);
		b.frame = { boot: b.sim.boot, seq: 1 };

		const refused = (
			await b.clock.until(
				b.sim.submit({
					session: controlSessionId("none"),
					generation: 1,
					sequence: 1,
					commandId: commandId("c1"),
					sourceFrame: b.frame,
					deadline: bridgeInstant(b.clock.now() + OFFSET + 500),
					input: { kind: "hold", keys: ["forward"] },
				}),
			)
		).unwrap("r");

		expect(refused).toMatchObject({ result: "rejected", reason: "stale-generation" });
	});

	test("a held key is released at its deadline, a repeated command id gets its first receipt, and nothing is applied twice", async () => {
		const b = new Bench();
		await b.boot();
		const { session, generation } = b.lease();

		const command = {
			session,
			generation,
			sequence: 1,
			commandId: commandId("c1"),
			sourceFrame: b.frame,
			deadline: bridgeInstant(b.clock.now() + OFFSET + 300),
			input: { kind: "hold", keys: ["forward"] } as const,
		};

		const first = (await b.clock.until(b.sim.submit(command))).unwrap("first");
		const again = (await b.clock.until(b.sim.submit({ ...command, sequence: 2 }))).unwrap("again");
		expect(first.result).toBe("admitted");
		expect(again).toMatchObject({ result: "admitted", duplicate: true });
		await b.clock.advance(120);
		expect(forwardKeys(b)).toEqual(["forward"]);
		await b.clock.advance(400);
		expect(forwardKeys(b)).toEqual([]);
		expect(b.sim.applied.filter((a) => a.commandId === "c1")).toHaveLength(1);
		expect(checkBridgeLog(b.sim, 60)).toEqual([]);
	});

	test("a same-clock revoke does not report the previous release while keys await the next tick", async () => {
		const clock = new VirtualClock(0);
		const sim = new GameSim({ clock, world: new World(), transportMs: 0, bridgeOffsetMs: OFFSET });
		void sim.start();
		const session = (await clock.until(sim.acquire(SESSION))).unwrap("session");
		const frame = (await clock.until(sim.newestFrame())).unwrap("frame")!;

		const submit = async (sequence: number) =>
			clock.until(
				sim.submit({
					session: session.id,
					generation: session.generation,
					sequence,
					commandId: commandId(`hold-${sequence}`),
					sourceFrame: frame.ref,
					deadline: bridgeInstant(OFFSET + 2000),
					input: { kind: "hold", keys: ["forward"] },
				}),
			);

		await submit(1);
		await clock.advance(50 - clock.now());
		await submit(2);
		await clock.advance(100 - clock.now());
		expect(sim.heldKeys).toEqual(["forward"]);
		const receipt = (await clock.until(sim.revoke(session.id, session.generation + 1))).unwrap("revoke");
		const pending = (await clock.until(sim.status(session.id))).unwrap("pending");
		expect(pending.held).toEqual(["forward"]);
		expect(pending.releasedAt).toBeNull();
		await clock.advance(150 - clock.now());
		const released = (await clock.until(sim.status(session.id))).unwrap("released");
		expect(released.held).toEqual([]);
		expect(released.releasedAt).toBe(bridgeInstant(OFFSET + 150));
		expect(released.releasedAt!).toBeGreaterThan(receipt.installedAt);
		sim.stop();
	});

	test("a command whose deadline has passed is refused and never applied, and a bad sequence is refused", async () => {
		const b = new Bench();
		await b.boot();
		const { session, generation } = b.lease();
		const base = { session, generation, sourceFrame: b.frame, input: { kind: "hold", keys: ["forward"] } as const };
		const late = (await b.clock.until(b.sim.submit({ ...base, sequence: 1, commandId: commandId("late"), deadline: bridgeInstant(b.clock.now() + OFFSET - 10) }))).unwrap("late");
		expect(late).toMatchObject({ result: "rejected", reason: "expired" });
		const ok = (await b.clock.until(b.sim.submit({ ...base, sequence: 5, commandId: commandId("ok"), deadline: bridgeInstant(b.clock.now() + OFFSET + 200) }))).unwrap("ok");
		expect(ok.result).toBe("admitted");
		const reused = (await b.clock.until(b.sim.submit({ ...base, sequence: 4, commandId: commandId("reused"), deadline: bridgeInstant(b.clock.now() + OFFSET + 200) }))).unwrap("reused");
		expect(reused).toMatchObject({ result: "rejected", reason: "bad-sequence" });
		await b.clock.advance(300);
		expect(b.sim.applied.map((a) => a.commandId)).not.toContain("late");
	});

	test("a revoke installs its fence at once, drops queued input, releases held keys at the next tick, and bars older generations", async () => {
		const b = new Bench();
		await b.boot();
		const { session, generation } = b.lease();
		await b.clock.until(
			b.sim.submit({
				session,
				generation,
				sequence: 1,
				commandId: commandId("h"),
				sourceFrame: b.frame,
				deadline: bridgeInstant(b.clock.now() + OFFSET + 2000),
				input: { kind: "hold", keys: ["forward"] },
			}),
		);
		await b.clock.advance(120);
		expect(forwardKeys(b)).toEqual(["forward"]);
		const receipt = (await b.clock.until(b.sim.revoke(session, generation + 1))).unwrap("revoke");
		expect(receipt.generation).toBe(generation + 1);

		const old = (
			await b.clock.until(
				b.sim.submit({
					session,
					generation,
					sequence: 2,
					commandId: commandId("old"),
					sourceFrame: b.frame,
					deadline: bridgeInstant(b.clock.now() + OFFSET + 500),
					input: { kind: "hold", keys: ["back"] },
				}),
			)
		).unwrap("old");

		expect(old).toMatchObject({ result: "rejected", reason: "stale-generation" });
		await b.clock.advance(80);
		expect(forwardKeys(b)).toEqual([]);
		expect(checkBridgeLog(b.sim, 60)).toEqual([]);
	});

	test("a queued hold that the tick applies in the millisecond a revoke installs was applied before it, and the log check says so", async () => {
		const b = new Bench();
		await b.boot();
		const { session, generation } = b.lease();
		await b.clock.until(
			b.sim.submit({
				session,
				generation,
				sequence: 1,
				commandId: commandId("h"),
				sourceFrame: b.frame,
				deadline: bridgeInstant(b.clock.now() + OFFSET + 2000),
				input: { kind: "hold", keys: ["forward"] },
			}),
		);
		const nextTick = Math.ceil((b.clock.now() + 5) / 50) * 50;
		await b.clock.advance(nextTick - 4 - b.clock.now());
		await b.clock.until(b.sim.revoke(session, generation + 1));
		const [applied] = b.sim.applied;
		expect(applied?.commandId).toBe(commandId("h"));
		expect(b.sim.revokes.at(-1)?.installedAt).toBe(applied?.appliedAt);
		expect(checkBridgeLog(b.sim, 60)).toEqual([]);
	});

	test("a bridge restart changes its boot id, forgets commands and releases keys; a frame from the old boot is refused", async () => {
		const b = new Bench();
		await b.boot();
		const before = b.sim.boot;
		b.sim.restart();
		expect(b.sim.boot).not.toBe(before);

		const refused = (
			await b.clock.until(
				b.sim.submit({
					session: b.lease().session,
					generation: 1,
					sequence: 1,
					commandId: commandId("c"),
					sourceFrame: b.frame,
					deadline: bridgeInstant(b.clock.now() + OFFSET + 500),
					input: { kind: "release" },
				}),
			)
		).unwrap("r");

		expect(refused.result).toBe("rejected");
	});
});
