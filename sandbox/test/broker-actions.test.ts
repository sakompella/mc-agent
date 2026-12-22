import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { World } from "./sim/world.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { failureOf } from "../../mcsdk/src/failures.ts";
import { fairState, stateText } from "../../mcsdk/src/state.ts";
import type { BridgeKey } from "../src/bridge/port.ts";
import { type SimRun, simRun } from "./support.ts";
import { waitUntil } from "./broker-support.ts";

describe("the broker on real sockets, against the game simulator", () => {
	let run: SimRun;

	beforeAll(async () => {
		run = await simRun();
	});

	afterAll(async () => {
		await run.stop();
	});

	test("observe gives the newest frame and the screen; a helper read is off", async () => {
		const sdk = await run.control();
		const seen = await sdk.core.observe();

		expect(seen.isOk() && seen.value.screen).toEqual({ id: expect.any(Number), kind: "game" });
		expect(
			seen.isOk() &&
				Buffer.from(seen.value.png ?? "", "base64")
					.subarray(1, 4)
					.toString(),
		).toBe("PNG");
		expect(await sdk.core.observe({ reads: ["crosshair"] })).toEqual(
			Result.err({ kind: "ReadOff", phase: "validation", read: "crosshair", message: expect.stringMatching(/fixed when the run starts.*On in this run: none$/) }),
		);
	});

	test("state is what the newest frame shows a player, as the builder makes it from that observation, with its text; it needs no control", async () => {
		const sdk = connect(run.layout.socket);
		const dump = (await sdk.core.state()).unwrap("state");
		const seen = (await sdk.core.observe()).unwrap("observe");

		expect(dump.state).toEqual(fairState(seen));
		expect(dump.text).toBe(stateText(dump.state));
		expect(dump.text).toStartWith("screen game; health 20/20");
	});

	test("a move holds forward, strafe and sprint together until its duration ends, then lets go", async () => {
		const sdk = await run.control();
		const moved = sdk.core.move({ forward: 1, strafe: 1, gait: "sprint", durationMs: 600 });

		await Bun.sleep(300);
		expect([...run.sim.heldKeys].sort()).toEqual(["forward", "right", "sprint"]);
		expect(await moved).toMatchObject({ status: "ok", value: { ended: "duration" } });
		await Bun.sleep(100);
		expect(run.sim.heldKeys).toEqual([]);
	});

	test("a move with jump and no direction holds jump alone", async () => {
		const sdk = await run.control();
		const moved = sdk.core.move({ forward: 0, strafe: 0, jump: true, durationMs: 400 });

		await Bun.sleep(200);
		expect(run.sim.heldKeys).toEqual(["jump"]);
		expect(await moved).toMatchObject({ status: "ok", value: { ended: "duration" } });
		await Bun.sleep(100);
		expect(run.sim.heldKeys).toEqual([]);
	});

	test("a move with jump holds jump with exactly the keys of its direction and gait, for all 27 combinations", async () => {
		const sdk = await run.control();
		const axes = [-1, 0, 1] as const;
		const gaits = ["walk", "sprint", "sneak"] as const;

		const heldFor = (forward: -1 | 0 | 1, strafe: -1 | 0 | 1, gait: (typeof gaits)[number]): BridgeKey[] => {
			const keys: BridgeKey[] = ["jump"];

			if (forward === 1) keys.push("forward");

			if (forward === -1) keys.push("back");

			if (strafe === 1) keys.push("right");

			if (strafe === -1) keys.push("left");

			if (gait !== "walk") keys.push(gait);

			return keys.sort();
		};

		for (const forward of axes)
			for (const strafe of axes)
				for (const gait of gaits) {
					const moved = sdk.core.move({ forward, strafe, gait, jump: true, durationMs: 5000 });

					if (gait === "sprint" && forward !== 1) {
						expect(await moved).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "gait" } });
						continue;
					}

					await waitUntil(() => run.sim.heldKeys.includes("jump"));
					expect([...run.sim.heldKeys].sort()).toEqual(heldFor(forward, strafe, gait));
					await sdk.core.stop();
					await waitUntil(() => run.sim.heldKeys.length === 0);
					await moved;
				}
	}, 60_000);

	test("bad arguments come back as BadArgument at their field", async () => {
		const sdk = await run.control();

		expect(await sdk.core.move({ forward: 0, strafe: 1, gait: "sprint", durationMs: 100 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "gait" } });
		expect(await sdk.core.move({ forward: 1, strafe: 0, durationMs: 0 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "durationMs" } });
		expect(await sdk.core.look({ yaw: 200, pitch: 0 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "yaw" } });
		expect(await sdk.core.aim({ yaw: 0, pitch: 91 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "pitch" } });
	});

	test("a look's result is the turn the client made, so a pitch stopped at straight down shows as less than asked", async () => {
		const sdk = await run.control();

		await sdk.core.look({ yaw: 0, pitch: 90 });
		await sdk.core.look({ yaw: 0, pitch: 90 });
		expect(await sdk.core.look({ yaw: 10, pitch: 45 })).toMatchObject({ status: "ok", value: { turn: { yaw: 10, pitch: 0 } } });
		expect(await sdk.core.look({ yaw: -20, pitch: -30 })).toMatchObject({ status: "ok", value: { turn: { yaw: -20, pitch: -30 } } });
	});

	test("an observation's camera is where the looks pointed it, its yaw kept within one turn", async () => {
		const sdk = await run.control();

		const camera = async () => {
			await Bun.sleep(100);
			const seen = (await sdk.core.observe()).unwrap("observe").camera;

			if (seen === undefined) throw new Error("the observation has no camera");

			return seen;
		};

		const withinOneTurn = (yaw: number) => ((((yaw + 180) % 360) + 360) % 360) - 180;
		const before = await camera();

		await sdk.core.look({ yaw: 170, pitch: -20 });
		await sdk.core.look({ yaw: 170, pitch: 0 });
		const after = await camera();

		expect(after.pitch).toBeCloseTo(Math.max(-90, before.pitch - 20));
		expect(after.yaw).toBeCloseTo(withinOneTurn(before.yaw + 340));
	});

	test("property: an aim points the observed camera at its target to a tenth of a degree from wherever it pointed, turning the shorter way round", async () => {
		const sdk = await run.control();
		const gap = (a: number, b: number) => Math.abs(((((a - b + 180) % 360) + 360) % 360) - 180);

		const camera = async () => {
			await Bun.sleep(80);
			const seen = (await sdk.core.observe()).unwrap("observe").camera;

			if (seen === undefined) throw new Error("the observation has no camera");

			return seen;
		};

		await hegel.testAsync(
			async (tc) => {
				const angle = (max: number) => tc.draw(gs.floats({ minValue: -max, maxValue: max }));

				await sdk.core.look({ yaw: angle(180), pitch: angle(90) });
				const target = { yaw: angle(3600), pitch: angle(90) };
				const turn = (await sdk.core.aim(target)).unwrap("aim").turn;
				const seen = await camera();

				expect(gap(seen.yaw, target.yaw)).toBeLessThanOrEqual(0.1);
				expect(Math.abs(seen.pitch - target.pitch)).toBeLessThanOrEqual(0.1);
				expect(Math.abs(turn?.yaw ?? Number.NaN)).toBeLessThanOrEqual(180);
			},
			{ testCases: 25 },
		);
	}, 60_000);

	test("property: the moves' summed displacements and the in-block parts of two observations recover where the player went, to a hundredth", async () => {
		const sdk = await run.control();
		const hundredths = (blocks: number) => Math.round(blocks * 100);

		const settled = async () => {
			await Bun.sleep(120);
			const seen = (await sdk.core.observe()).unwrap("observe").inBlock;

			if (seen === undefined) throw new Error("the observation has no in-block position");

			return { inBlock: seen, feet: run.world.feet };
		};

		const recovered = (summed: number, from: number, to: number) => {
			const part = hundredths(to) - hundredths(from);

			return Math.round((hundredths(summed) - part) / 100) * 100 + part;
		};

		await hegel.testAsync(
			async (tc) => {
				const start = await settled();
				const moved = { dx: 0, dy: 0, dz: 0 };

				const add = async (outcome: Awaited<ReturnType<typeof sdk.core.move>>) => {
					const step = (await outcome.unwrap("move").settled).unwrap("settled").moved;

					if (step === undefined) throw new Error("the move reported no displacement");
					moved.dx += step.dx;
					moved.dz += step.dz;
					moved.dy += step.dy;
				};

				for (let i = tc.draw(gs.integers({ minValue: 1, maxValue: 3 })); i > 0; i--) {
					await sdk.core.look({ yaw: tc.draw(gs.integers({ minValue: -180, maxValue: 180 })), pitch: 0 });

					const move = {
						forward: tc.draw(gs.sampledFrom([-1, 0, 1] as const)),
						strafe: tc.draw(gs.sampledFrom([-1, 0, 1] as const)),
						durationMs: tc.draw(gs.integers({ minValue: 100, maxValue: 400 })),
					};

					if (tc.draw(gs.booleans())) {
						const replaced = sdk.core.move({ ...move, durationMs: 5000 });

						await Bun.sleep(move.durationMs);
						const next = sdk.core.move(move);

						await add(await replaced);
						await add(await next);
					} else await add(await sdk.core.move(move));
				}

				const end = await settled();
				expect(recovered(moved.dx, start.inBlock.x, end.inBlock.x)).toBe(hundredths(end.feet.x) - hundredths(start.feet.x));
				expect(recovered(moved.dy, start.inBlock.y, end.inBlock.y)).toBe(hundredths(end.feet.y) - hundredths(start.feet.y));
				expect(recovered(moved.dz, start.inBlock.z, end.inBlock.z)).toBe(hundredths(end.feet.z) - hundredths(start.feet.z));
			},
			{ testCases: 6 },
		);
	}, 90_000);

	test("look and say are applied; a newer move replaces the running one, and stop ends it as stopped", async () => {
		const sdk = await run.control();
		const looks = run.sim.applied.filter((a) => a.kind === "look").length;

		expect(await sdk.core.look({ yaw: 30, pitch: -5 })).toMatchObject({ status: "ok", value: { command: expect.any(String) } });
		expect(run.sim.applied.filter((a) => a.kind === "look").length).toBe(looks + 1);
		expect(await sdk.core.say("hello from a program")).toMatchObject({ status: "ok" });
		expect(run.sim.chat.sent.at(-1)?.text).toBe("hello from a program");

		const first = sdk.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

		await Bun.sleep(300);
		const second = sdk.core.move({ forward: -1, strafe: 0, durationMs: 5000 });

		expect(await first).toMatchObject({ status: "ok", value: { ended: "replaced" } });
		await Bun.sleep(300);
		expect(run.sim.heldKeys).toEqual(["back"]);
		expect(await sdk.core.stop()).toMatchObject({ status: "ok" });
		expect(await second).toMatchObject({ status: "ok", value: { ended: "stopped" } });
		expect(run.sim.heldKeys).toEqual([]);
	});
});

describe("a move that held walking keys", () => {
	const walk = (tc: hegel.TestCase) => ({
		forward: tc.draw(gs.sampledFrom([-1, 0, 1] as const)),
		strafe: tc.draw(gs.sampledFrom([-1, 0, 1] as const)),
		jump: tc.draw(gs.booleans()),
		durationMs: tc.draw(gs.integers({ minValue: 100, maxValue: 400 })),
	});

	const holdsWalkingKey = (move: { forward: number; strafe: number }) => move.forward !== 0 || move.strafe !== 0;

	test("property: its settled is blocked when the player is boxed in, and is not blocked when it walks", async () => {
		const boxed = await simRun(new World([], { boxedIn: true }));
		const open = await simRun();

		try {
			const [boxedSdk, openSdk] = [await boxed.control(), await open.control()];

			await hegel.testAsync(
				async (tc) => {
					const move = walk(tc);
					const stuck = (await (await boxedSdk.core.move(move)).unwrap("move").settled).unwrap("settled");
					const walked = (await (await openSdk.core.move(move)).unwrap("move").settled).unwrap("settled");

					expect(stuck.blocked).toBe(holdsWalkingKey(move) ? true : undefined);
					expect(walked.blocked).toBe(holdsWalkingKey(move) ? false : undefined);
				},
				{ testCases: 8 },
			);
		} finally {
			await boxed.stop();
			await open.stop();
		}
	}, 60_000);

	test("has a settled that says nothing of blocked when a newer move replaced it", async () => {
		const run = await simRun(new World([], { boxedIn: true }));

		try {
			const sdk = await run.control();
			const replaced = sdk.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

			await Bun.sleep(150);
			const next = sdk.core.move({ forward: 1, strafe: 0, durationMs: 200 });

			expect((await replaced).unwrap("move")).toMatchObject({ ended: "replaced" });
			expect((await (await replaced).unwrap("move").settled).unwrap("settled").blocked).toBeUndefined();
			expect((await (await next).unwrap("move").settled).unwrap("settled").blocked).toBe(true);
		} finally {
			await run.stop();
		}
	});
});

test("a client whose mod predates aim refuses it as BadArgument saying so, and a relative look still turns", async () => {
	const run = await simRun(new World(), { aims: false });

	try {
		const sdk = await run.control();
		const refused = await sdk.core.aim({ yaw: 90, pitch: 0 });

		expect(refused).toMatchObject({ status: "error", error: { kind: "BadArgument", phase: "validation", field: "input" } });
		expect(refused.isErr() && "message" in refused.error ? refused.error.message : "").toContain("predates aim");
		expect(await sdk.core.look({ yaw: 30, pitch: 0 })).toMatchObject({ status: "ok", value: { turn: { yaw: 30, pitch: 0 } } });
	} finally {
		await run.stop();
	}
});

test.each([
	["expired", "expired", "timeout"],
	["unsupported", "unsupported", "unsupported"],
	["boot-mismatch", "unready", "busy"],
] as const)("an input the client refuses as %s is Busy (%s), for the SDK caller and in the trace, and a bot call's code is %s", async (refusal, reason, code) => {
	const run = await simRun();

	try {
		const sdk = await run.control();

		run.sim.submit = async (args) => Result.ok({ commandId: args.commandId, boot: run.sim.boot, duplicate: false, result: "rejected", reason: refusal });
		expect(await sdk.core.move({ forward: 1, strafe: 0, durationMs: 100 })).toEqual(Result.err({ kind: "Busy", phase: "dispatch", reason }));
		expect(run.lines().find((line) => line.kind === "game-action" && line.name === "move")?.attrs).toMatchObject({ error: "Busy", reason });
		expect(failureOf({ kind: "Busy", phase: "dispatch", reason }).code).toBe(code);
	} finally {
		await run.stop();
	}
});
