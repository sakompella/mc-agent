import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type Controlled, Ownership } from "../src/control.ts";
import { Game } from "../src/game.ts";
import type { ActionOutcome } from "../src/protocol.ts";
import type { EventBody } from "../../mcsdk/src/public-events.ts";
import { GameSim } from "./sim/game-sim.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { World } from "./sim/world.ts";

type Execution = { id: string };

type Step = { kind: "take" | "release" | "pause" | "resume" | "close" | "settle"; who: number };

const EXECUTIONS: Execution[] = [{ id: "a" }, { id: "b" }, { id: "c" }];

/** A game whose key releases finish only when the test settles them, in any order, and whose journal keeps the control lines. */
const deferredGame = () => {
	const pending: (() => void)[] = [];
	const journal: EventBody[] = [];
	const released: ActionOutcome = { ok: false, error: { kind: "ClientGone", phase: "dispatch" } };

	const stop = (): Promise<ActionOutcome> => new Promise((resolve) => pending.push(() => resolve(released)));

	return { game: { events: { append: (body: EventBody) => void journal.push(body) }, stop } satisfies Controlled, pending, journal };
};

test("property: however the old holders' key releases finish, the journal's control lines are in the order the changes happen, so replaying them names the execution that may send, and none may once input is closed", async () => {
	const step = gs
		.tuples(gs.sampledFrom<Step["kind"]>(["take", "take", "release", "pause", "resume", "close", "settle", "settle"]), gs.integers({ minValue: 0, maxValue: 2 }))
		.map(([kind, who]): Step => ({ kind, who }));

	await hegel.testAsync(async (tc) => {
		const { game, pending, journal } = deferredGame();
		const control = new Ownership<Execution>(game);
		const handoffs: Promise<unknown>[] = [];

		for (const { kind, who } of tc.draw(gs.arrays(step, { maxSize: 24 }))) {
			const execution = EXECUTIONS[who] ?? EXECUTIONS[0];

			if (execution === undefined) throw new Error("no execution");

			if (kind === "take") handoffs.push(control.grant(execution));
			else if (kind === "release") handoffs.push(control.revoke(execution));
			else if (kind === "pause") handoffs.push(control.pause());
			else if (kind === "resume") control.resume();
			else if (kind === "close") handoffs.push(control.close());
			else pending.splice(who % Math.max(pending.length, 1), 1)[0]?.();
		}

		while (pending.length > 0) pending.pop()?.();
		await Promise.all(handoffs);

		let replayed: string | null = null;

		for (const entry of journal) {
			if (entry.kind === "control.granted") {
				expect(replayed).toBeNull();
				replayed = entry.execution;
			} else if (entry.kind === "control.lost") {
				expect<string | null>(entry.execution).toBe(replayed);
				replayed = null;
			}
		}

		expect(replayed).toBe(EXECUTIONS.find((execution) => control.holds(execution))?.id ?? null);

		if (control.closed) expect(replayed).toBeNull();
	});
});

test("a pause waits for the keys of an execution that has just ended, whose stop is still on its way", async () => {
	const { game, pending } = deferredGame();
	const control = new Ownership<Execution>(game);
	const last = { id: "a" };
	let paused = false;

	await control.grant(last);
	const ended = control.revoke(last);
	const pause = control.pause().then(() => (paused = true));

	await Bun.sleep(1);
	expect(paused).toBe(false);
	pending.shift()?.();
	await Promise.all([ended, pause]);
	expect(pending).toEqual([]);
});

test("a pause whose stop never reached the bridge is answered with its holder, once the keys it held are up", async () => {
	const clock = new VirtualClock(0);
	const sim = new GameSim({ clock, world: new World() });
	void sim.start();
	await clock.advance(200);
	const game = new Game(sim, clock);
	(await clock.until(game.start())).unwrap();
	const control = new Ownership<Execution>(game);
	const holder = { id: "a" };

	await clock.until(control.grant(holder));
	void game.move("a", control.fence, { forward: 1, strafe: 0, durationMs: 60_000 });
	await clock.advance(300);
	expect(sim.heldKeys).toEqual(["forward"]);
	sim.faults.dropStops = 1;

	expect(await clock.until(control.pause())).toBe(holder);
	expect(sim.heldKeys).toEqual([]);
	sim.stop();
});
