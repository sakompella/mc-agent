import { expect, test } from "bun:test";
import { controlOutages, type GiveUp } from "../src/control-outage.ts";
import { controlSessionId, fence } from "../src/bridge/ids.ts";
import type { ControlLoss } from "../src/bridge/port.ts";
import { Game } from "../src/game.ts";
import { GameSim } from "./sim/game-sim.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { World } from "./sim/world.ts";

const loss = (at: number, expiresAt: number | null = at): ControlLoss => ({ session: controlSessionId("lost"), at, expiresAt, reason: "renewal lease elapsed" });

/** Outages whose retakes answer `answers` in turn, then `taken`; `log` has each effect, with the clock's time for the retakes and the paused time for the ends. */
const outages = (clock: VirtualClock, answers: ("taken" | "foreign" | "failed")[], limitMs: number, releaseMs = 0) => {
	const log: (string | number)[][] = [];

	const run = controlOutages(
		clock,
		{
			hold: async () => (log.push(["hold"]), true),
			release: async () => {
				await clock.sleep(releaseMs);
				log.push(["release"]);
			},
			retake: async () => (log.push(["retake", clock.now()]), answers.shift() ?? "taken"),
			closed: () => false,
			began: () => void log.push(["began"]),
			regained: (_loss, pausedMs) => void log.push(["regained", pausedMs]),
			gaveUp: (_loss, pausedMs, why: GiveUp) => void log.push(["gave up", why, pausedMs]),
		},
		limitMs,
	);

	return { log, run };
};

test("a lost session pauses the run until a retake takes it back, tried at once and then after growing waits", async () => {
	const clock = new VirtualClock(1000);
	const { log, run } = outages(clock, ["failed", "failed"], 60_000);

	await clock.until(run.lost(loss(1000)));

	expect(log).toEqual([["hold"], ["began"], ["retake", 1000], ["retake", 1250], ["retake", 1750], ["regained", 750], ["release"]]);
});

test("the outages of a run share one limit, past which the run stays paused and the outage is given up on; another sender holding the bridge is given up on at once", async () => {
	const clock = new VirtualClock(0);
	const { log, run } = outages(clock, ["failed", "failed", "failed", "taken", "failed", "failed"], 2500);

	await clock.until(run.lost(loss(0)));
	await clock.until(run.lost(loss(clock.now())));

	expect(log.filter(([what]) => what !== "retake")).toEqual([["hold"], ["began"], ["regained", 1750], ["release"], ["hold"], ["began"], ["gave up", "limit", 750]]);

	const foreign = outages(clock, ["foreign"], 2500);
	await clock.until(foreign.run.lost(loss(clock.now())));

	expect(foreign.log.filter(([what]) => what !== "retake")).toEqual([["hold"], ["began"], ["gave up", "foreign", 0]]);
});

test("a session lost again before the outage before it ended its pause waits for that end, and a lost lease keeper is given up on at once", async () => {
	const clock = new VirtualClock(0);
	const { log, run } = outages(clock, [], 60_000, 100);
	const first = run.lost(loss(0));

	await clock.settle();
	const second = run.lost(loss(clock.now()));

	await clock.until(Promise.all([first, second]));
	expect(log.filter(([what]) => what !== "retake")).toEqual([["hold"], ["began"], ["regained", 0], ["release"], ["hold"], ["began"], ["regained", 0], ["release"]]);

	const keeper = outages(clock, [], 60_000);
	await clock.until(keeper.run.lost(loss(clock.now(), null)));

	expect(keeper.log).toEqual([["gave up", "keeper", 0]]);
});

test.each([
	["the limit passes", "limit", "taken"],
	["game input closes", "closed", "taken"],
	["game input closes", "closed", "foreign"],
] as const)("a retake that answers after %s is no regain: the outage is given up on as %s, whatever it answered (%s)", async (_, why, answer) => {
	const clock = new VirtualClock(0);
	const log: (string | number)[][] = [];
	let closed = false;

	const run = controlOutages(
		clock,
		{
			hold: async () => true,
			release: async () => void log.push(["release"]),
			retake: async () => {
				await clock.sleep(why === "limit" ? 3000 : 100);
				closed = why === "closed";

				return answer;
			},
			closed: () => closed,
			began: () => undefined,
			regained: (_loss, pausedMs) => void log.push(["regained", pausedMs]),
			gaveUp: (_loss, pausedMs, given: GiveUp) => void log.push(["gave up", given, pausedMs]),
		},
		2500,
	);

	await clock.until(run.lost(loss(0)));

	expect(log).toEqual(why === "limit" ? [["gave up", "limit", 3000]] : [["gave up", "closed", 100], ["release"]]);
});

test("a hold running when its session is lost never applies under the session the game takes back, and input after the retake applies", async () => {
	const clock = new VirtualClock(0);
	const sim = new GameSim({ clock, world: new World() });
	void sim.start();
	await clock.advance(200);
	const game = new Game(sim, clock);
	(await clock.until(game.start())).unwrap();
	const lost = game.controlSession;

	if (lost === null) throw new Error("the game took no session");
	const moving = game.move("before", fence(1), { forward: 1, strafe: 0, durationMs: 5000 });

	await clock.advance(300);
	sim.loseControl();
	const lostAt = sim.bridgeNow();

	await clock.advance(200);
	expect((await clock.until(game.retake(lost))).unwrap()).toBe("taken");
	expect((await clock.until(moving)).ok).toBe(false);
	const moved = await clock.until(game.move("after", fence(1), { forward: 1, strafe: 0, durationMs: 300 }));

	expect(moved.ok).toBe(true);
	expect(sim.applied.filter((applied) => applied.appliedAt >= lostAt).every((applied) => applied.commandId.startsWith("after"))).toBe(true);
	expect(sim.applied.some((applied) => applied.commandId.startsWith("after"))).toBe(true);
	sim.stop();
});
