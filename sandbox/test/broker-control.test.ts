import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { present } from "../../mcsdk/src/present.ts";
import { systemClock } from "../src/bridge/clock.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { connect, filePapercut } from "../../mcsdk/src/client.ts";
import { startBroker } from "../src/broker.ts";
import { Game } from "../src/game.ts";
import { openTraceFile } from "../src/trace.ts";
import { rawExecution, type SimRun, simRun, tempRun } from "./support.ts";
import { LEASE_MS, LOADED_WAIT_MS, waitUntil } from "./broker-support.ts";

describe("the broker on real sockets, against the game simulator", () => {
	let run: SimRun;

	beforeAll(async () => {
		run = await simRun();
	});

	afterAll(async () => {
		await run.stop();
	});

	test("a new execution has no control until it takes it; control.status says which one holds it", async () => {
		const sdk = connect(run.layout.socket);

		expect(await sdk.core.control.status()).toEqual(Result.ok({ held: false }));
		expect(await sdk.core.look({ yaw: 10, pitch: 0 })).toEqual(
			Result.err({ kind: "NoControl", phase: "ownership", message: expect.stringMatching(/Each process.*takeControl.*ends when the process ends/) }),
		);
		const holder = await run.control();

		expect(await holder.core.control.status()).toEqual(Result.ok({ held: true }));
		expect(await sdk.core.control.status()).toEqual(Result.ok({ held: false }));
	});

	test("a program that asked for onPreempted return gets the Preempted error as an Err, and its NoControl stays for a program that let go itself", async () => {
		const handler = connect(run.layout.socket);
		const quitter = connect(run.layout.socket);
		const taker = connect(run.layout.socket);

		await handler.core.takeControl({ onPreempted: "return" });
		await quitter.core.takeControl();
		await quitter.core.releaseControl();
		await taker.core.takeControl();

		expect(await handler.core.look({ yaw: 10, pitch: 0 })).toEqual(
			Result.err({ kind: "Preempted", phase: "ownership", by: expect.stringMatching(/^x-/), at: expect.stringMatching(/^\d{4}-/), message: expect.stringContaining("control was taken by") }),
		);
		expect(await quitter.core.look({ yaw: 10, pitch: 0 })).toMatchObject({ status: "error", error: { kind: "NoControl" } });
		await handler.core.takeControl();
		expect(await handler.core.look({ yaw: 10, pitch: 0 })).toMatchObject({ status: "ok" });
		expect(await taker.core.send({ kind: "look", yaw: 10, pitch: 0 })).toMatchObject({ status: "error", error: { code: "preempted", by: expect.stringMatching(/^x-/) } });
	});

	test("send answers any request kind as the broker answers it: a result, a game action's outcome as JSON, or a refusal", async () => {
		const holder = await run.control();
		const other = connect(run.layout.socket);

		expect(await holder.core.send({ kind: "ping" })).toEqual(Result.ok({ pong: true }));
		expect(await holder.core.send({ kind: "control.status" })).toEqual(Result.ok({ held: true }));
		expect(await holder.core.send({ kind: "look", yaw: 10, pitch: 0 })).toMatchObject({ status: "ok", value: { ok: true, value: { command: expect.any(String) } } });
		expect(await holder.core.send({ kind: "look", yaw: 999, pitch: 0 })).toMatchObject({ status: "error", error: { code: "bad-request", field: "/yaw" } });
		expect(await holder.core.send({ kind: "hello" })).toMatchObject({ status: "error", error: { code: "bad-request" } });
		expect(await other.core.send({ kind: "look", yaw: 10, pitch: 0 })).toMatchObject({ status: "error", error: { code: "no-control" } });
		expect(await other.core.send({ kind: "ai.generate", model: "haiku", prompt: "hello" })).toMatchObject({ status: "error", error: { code: "unknown-alias" } });
	});

	test("chat needs no control", async () => {
		await run.control();
		const sdk = connect(run.layout.socket);

		expect(await sdk.core.say("said without control")).toMatchObject({ status: "ok" });
		expect(run.sim.chat.sent.at(-1)?.text).toBe("said without control");
	});

	test("property: a papercut's stamp is the broker's, whatever parent its execution claims; the claim is recorded apart, needs no control, and a report out of its bounds is BadArgument", async () => {
		const report = { summary: "walk has no way to say how far", expected: "a distance", happened: "only Applied" };

		await hegel.testAsync(
			async (tc) => {
				const claimed = tc.draw(gs.optional(gs.text({ alphabet: "abcdef-0123456789", minSize: 1, maxSize: 64 })));
				const before = run.papercuts.length;

				expect(await filePapercut(run.layout.socket, claimed === null ? {} : { parent: claimed }, report)).toEqual(Result.ok({ recorded: true }));
				const filed = run.papercuts.at(-1);

				const traced = run
					.lines()
					.filter((line) => line.kind === "papercut")
					.at(-1);

				const execution = run.lines().find((line) => line.name === "hello" && line.execution === filed?.stamp.execution);

				expect(run.papercuts.length).toBe(before + 1);
				expect(filed).toEqual({ report, stamp: { execution: expect.stringMatching(/^x-/), span: traced?.span ?? "", phase: "play" }, claimed: { parent: claimed ?? null } });
				expect(traced).toMatchObject({ execution: filed?.stamp.execution, parent: execution?.parent, status: "ok", attrs: { summary: report.summary } });
				expect(execution?.attrs.claimedParent).toBe(claimed ?? null);
			},
			{ testCases: 20 },
		);
		expect(await filePapercut(run.layout.socket, {}, { ...report, summary: "x".repeat(501) })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "summary" } });
	});

	test("a take preempts the holder: its hold is cancelled, its next action ends the program with an error naming the taker, and the take names it", async () => {
		const older = await run.control();
		const held = older.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

		await Bun.sleep(300);
		const newer = connect(run.layout.socket);

		expect(await newer.core.takeControl()).toEqual(Result.ok({ held: true }));
		expect(await held).toEqual(Result.err({ kind: "Cancelled", phase: "ownership", reason: "preempted" }));
		expect(older.core.look({ yaw: 10, pitch: 0 })).rejects.toThrow(/control was taken by x-[0-9a-f]+ \(execution x-[0-9a-f]+\) at \d{4}-.*; this program has no control/);
		expect(await newer.core.look({ yaw: 10, pitch: 0 })).toMatchObject({ status: "ok" });
		const take = run.lines().findLast((line) => line.name === "control.take");

		expect(take?.attrs.previous).toEqual(expect.stringMatching(/^x-/));
		expect(take?.attrs.previous).not.toBe(take?.execution);
	});

	test("a Preempted message names the bash command that started the program that took control, and the thrown error says what to do", async () => {
		const older = await run.control();

		run.broker.bashCalls.start("span-of-bash-7", 7);
		const newer = connect(run.layout.socket, () => ({ parent: "span-of-bash-7" }));

		await newer.core.takeControl();
		const refused = older.core.look({ yaw: 10, pitch: 0 });

		expect(refused).rejects.toThrow(
			/control was taken by x-[0-9a-f]+ \(bash 7, execution x-[0-9a-f]+\) at \d{4}-.*; this program has no control\. A program that calls takeControl\(\) ends the one that holds control/,
		);
		expect(refused).rejects.not.toThrow(/onPreempted/);
	});

	test("a release lets go of the holder's keys at once and leaves no one in control; a release by another execution changes nothing", async () => {
		const holder = await run.control();
		const other = connect(run.layout.socket);
		const held = holder.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

		await Bun.sleep(300);
		expect(run.sim.heldKeys).toEqual(["forward"]);
		expect(await other.core.releaseControl()).toEqual(Result.ok({ held: false }));
		expect(run.sim.heldKeys).toEqual(["forward"]);
		expect(await holder.core.releaseControl()).toEqual(Result.ok({ held: false }));
		expect(run.sim.heldKeys).toEqual([]);
		expect(await held).toMatchObject({ status: "error", error: { kind: "Cancelled" } });
		expect(await holder.core.control.status()).toEqual(Result.ok({ held: false }));
	});

	test("a program that dies mid-move lets go of the keys within one lease, and its execution ends", async () => {
		const program = await rawExecution(run.layout.socket);

		await program.send({ id: "t", kind: "control.take" });
		program.socket.write(`${JSON.stringify({ id: "m", kind: "move", forward: 1, strafe: 0, durationMs: 8000 })}\n`);
		await Bun.sleep(400);
		expect(run.sim.heldKeys).toEqual(["forward"]);
		const diedAt = performance.now();

		program.socket.destroy();

		while (run.sim.heldKeys.length > 0 && performance.now() - diedAt < 2000) await Bun.sleep(5);
		expect(performance.now() - diedAt).toBeLessThan(250 + 100);
		await waitUntil(() => run.lines().some((line) => line.kind === "execution" && line.execution === program.execution));
	});

	test("property: for any takes, releases, hang-ups and moves in flight, the newest taker still connected holds control, and no input of an execution applies after it lost control", async () => {
		type Step = { kind: "take" | "release" | "hang-up" | "move"; who: number; gapMs: number };

		const step = gs
			.tuples(gs.sampledFrom<Step["kind"]>(["take", "take", "release", "hang-up", "move", "move"]), gs.integers({ minValue: 0, maxValue: 2 }), gs.integers({ minValue: 0, maxValue: 40 }))
			.map(([kind, who, gapMs]): Step => ({ kind, who, gapMs }));

		let asked = 0;

		await hegel.testAsync(
			async (tc) => {
				const steps = tc.draw(gs.arrays(step, { minSize: 1, maxSize: 10 }));
				const programs = await Promise.all([0, 1, 2].map(() => rawExecution(run.layout.socket)));
				const gone = new Set<number>();
				let holder: number | null = null;
				// Control changes as the simulator's applied inputs saw them: how many it had applied when an execution lost control, or was about to take it back. No clock is compared, so load does not matter.
				const changes: { who: number; applied: number; kind: "lost" | "regained" }[] = [];
				const lose = (who: number) => changes.push({ who, applied: run.sim.applied.length, kind: "lost" });

				for (const { kind, who, gapMs } of steps) {
					const program = programs[who];

					if (program === undefined || gone.has(who)) continue;

					if (kind === "hang-up") {
						program.socket.destroy();
						gone.add(who);

						if (holder === who) holder = null;
					} else if (kind === "move") void program.send({ id: `m${++asked}`, kind: "move", forward: 1, strafe: 0, durationMs: 200 });
					else if (kind === "take") {
						changes.push({ who, applied: run.sim.applied.length, kind: "regained" });
						await program.send({ id: `c${++asked}`, kind: "control.take" });

						if (holder !== null && holder !== who) lose(holder);
						holder = who;
					} else {
						await program.send({ id: `c${++asked}`, kind: "control.release" });

						if (holder === who) {
							lose(who);
							holder = null;
						}
					}

					await Bun.sleep(gapMs);
				}

				const ended = (who: number) => run.lines().some((line) => line.kind === "execution" && line.execution === programs[who]?.execution);

				await waitUntil(() => [...gone].every(ended), LOADED_WAIT_MS);

				for (const who of gone) lose(who);
				const live = [0, 1, 2].filter((who) => !gone.has(who));
				// SAFETY: the broker answers control.status with whether the execution holds control.
				const held = await Promise.all(live.map(async (who) => ((await programs[who]?.send({ id: `s${++asked}`, kind: "control.status" }))?.result as { held: boolean } | undefined)?.held));

				expect(held).toEqual(live.map((who) => who === holder));

				for (const program of programs) program.socket.destroy();
				await Promise.all(programs.map((program) => program.closed));
				await waitUntil(() => programs.every((_, who) => ended(who)), LOADED_WAIT_MS);

				for (const who of live) lose(who);
				await Bun.sleep(LEASE_MS);

				for (const [who, { execution }] of programs.entries()) {
					const mine = changes.filter((change) => change.who === who);

					const appliedAt = run.sim.applied.flatMap((input, index) => (input.commandId.startsWith(`${execution}.`) ? [index] : []));

					for (const [at, change] of mine.entries()) {
						if (change.kind !== "lost") continue;
						const regained = mine.slice(at + 1).find((later) => later.kind === "regained")?.applied ?? Number.POSITIVE_INFINITY;

						expect(appliedAt.filter((index) => index >= change.applied && index < regained)).toEqual([]);
					}
				}
			},
			{ testCases: 15 },
		);
	}, 120_000);
});

test("a flood stops dispatch at sixteen requests until answers complete", async () => {
	const run = await simRun();
	const client = createConnection(run.layout.socket);
	client.setEncoding("utf8");
	let received = "";
	client.on("data", (chunk) => {
		received += chunk;
	});

	try {
		await new Promise<void>((resolve) => client.once("connect", resolve));
		client.write(`${JSON.stringify({ id: "hello", kind: "hello" })}\n`);

		while (!received.includes("\n")) await Bun.sleep(10);
		client.write(`${JSON.stringify({ id: "head", kind: "events.read", cursor: null })}\n`);

		while (received.trim().split("\n").length < 2) await Bun.sleep(10);
		const head: { result: { cursor: number } } = JSON.parse(received.trim().split("\n")[1] ?? "");
		const start = run.lines().length;
		client.write(Array.from({ length: 64 }, (_, i) => JSON.stringify({ id: `wait${i}`, kind: "events.read", cursor: head.result.cursor, waitMs: 300 })).join("\n") + "\n");
		await Bun.sleep(100);
		expect(received).toContain("hello");
		expect(run.lines().length - start).toBe(0);
		await Bun.sleep(300);
		expect(run.lines().length - start).toBe(16);

		while (run.lines().length - start < 64) await Bun.sleep(20);
	} finally {
		client.destroy();
		await run.stop();
	}
});

test("the SDK gets only requested helpers from the observed frame, on either sandbox socket", async () => {
	const run = tempRun("helper-frame-");

	const helpers = {
		heightGrid: { turn: "grid lined up with your view", rows: [["0"]] },
		crosshair: { kind: "target", name: "stone", blocks: 3, inReach: true } as const,
		entities: [
			{ kind: "pig", box: { left: 10, top: 20, right: 30, bottom: 40 }, blocks: 5 },
			{ kind: "item", box: { left: 50, top: 60, right: 70, bottom: 80 }, item: "oak_log" },
			{ kind: "player", box: { left: 5, top: 6, right: 7, bottom: 8 }, blocks: 9, name: "lamo_e5" },
		],
		visibleSurfaces: [{ name: "oak_log", box: { left: 50, top: 20, right: 70, bottom: 90 }, cells: 5, turn: { yaw: -12, pitch: 3 } }],
		screenCues: { crack: 2, overlays: ["water"] as const },
	};

	const sim = new GameSim({ clock: systemClock, world: new World(), ...helpers });

	void sim.start();
	const game = new Game(sim, systemClock);
	const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();

	const broker = (
		await startBroker({
			run: "helpers",
			socketPath: run.layout.socket,
			forkSocketPath: run.layout.forkSocket,
			runtimeSocketPath: run.layout.runtimeSocket,
			trace,
			game,
			reads: ["heightGrid", "crosshair", "entities", "visibleSurfaces", "itemNames", "screenCues"],
			papercut: () => undefined,
		})
	).unwrap();

	try {
		for (const socket of [run.layout.socket, run.layout.forkSocket]) {
			const sdk = connect(socket);

			expect(await sdk.core.observe({ reads: ["heightGrid", "crosshair", "entities", "visibleSurfaces", "itemNames", "screenCues"] })).toMatchObject({ status: "ok", value: helpers });
			const one = await sdk.core.observe({ reads: ["entities"] });

			if (one.isErr()) throw new Error(one.error.kind);
			expect(one.value.entities).toEqual(helpers.entities.map(({ kind, box, blocks, name }) => present({ kind, box, blocks, name })));
			expect(one.value).not.toHaveProperty("heightGrid");
			expect(one.value).not.toHaveProperty("crosshair");
			expect(one.value).not.toHaveProperty("visibleSurfaces");
			expect(one.value).not.toHaveProperty("screenCues");
		}
	} finally {
		await broker.stop();
		trace.close();
		sim.stop();
		run.remove();
	}
});

test("property: once the runtime closes game input, the holder's keys are released and every game request of any execution is refused NoControl, a resume included; reads and papercuts still work, the papercuts stamped post-run", async () => {
	const run = await simRun();

	try {
		const holder = await run.control();
		const moving = holder.core.move({ forward: 1, strafe: 0, durationMs: 8000 });

		await waitUntil(() => run.sim.heldKeys.includes("forward"));
		expect(await filePapercut(run.layout.socket, {}, { summary: "during play", expected: "a", happened: "b" })).toEqual(Result.ok({ recorded: true }));
		expect(await run.runtime({ kind: "control.close" })).toMatchObject({ ok: true, result: { closed: true } });
		expect(await moving).toMatchObject({ status: "error" });
		await waitUntil(() => run.sim.heldKeys.length === 0);
		await run.runtime({ kind: "control.resume" });
		const chats = run.sim.chat.sent.length;

		const requests = [
			{ kind: "control.take" },
			{ kind: "say", text: "after the end" },
			{ kind: "move", forward: 1, strafe: 0, durationMs: 100 },
			{ kind: "look", yaw: 10, pitch: 0 },
			{ kind: "stop" },
			{ kind: "interact", input: { click: "attack" } },
			{ kind: "gui.click", target: { x: 0.5, y: 0.5 }, screen: 1 },
		] as const;

		await hegel.testAsync(
			async (tc) => {
				const request = tc.draw(gs.sampledFrom([...requests]));
				const sdk = tc.draw(gs.booleans()) ? holder : connect(run.layout.socket);

				expect(await sdk.core.send(request)).toMatchObject({ status: "error", error: { code: "no-control" } });
			},
			{ testCases: 30 },
		);
		expect(run.sim.heldKeys).toEqual([]);
		expect(run.sim.chat.sent.length).toBe(chats);
		expect(await holder.core.control.status()).toEqual(Result.ok({ held: false }));
		expect((await holder.core.observe()).isOk()).toBe(true);
		expect(await holder.core.send({ kind: "events.read", cursor: null })).toMatchObject({ status: "ok" });
		expect(await filePapercut(run.layout.socket, {}, { summary: "after the end", expected: "a", happened: "b" })).toEqual(Result.ok({ recorded: true }));
		expect(run.papercuts.map(({ report, stamp }) => [report.summary, stamp.phase])).toEqual([
			["during play", "play"],
			["after the end", "post-run"],
		]);
	} finally {
		await run.stop();
	}
}, 60_000);

test("a fork cannot start a fork of its own, and while the run is paused no execution's chat is sent until it resumes", async () => {
	const run = await simRun();

	try {
		const fork = await rawExecution(`${run.layout.socket}.fork`);

		expect(await fork.send({ id: "f", kind: "ai.fork", task: "look around" })).toMatchObject({ ok: false, error: { code: "no-control" } });
		fork.socket.destroy();
		const sdk = connect(run.layout.socket);

		expect(await run.runtime({ kind: "control.pause" })).toMatchObject({ ok: true });
		expect(await sdk.core.send({ kind: "say", text: "while paused" })).toMatchObject({ status: "error", error: { code: "no-control" } });
		expect(run.sim.chat.sent).toEqual([]);
		expect(await run.runtime({ kind: "control.resume" })).toMatchObject({ ok: true });
		expect(await sdk.core.send({ kind: "say", text: "after the pause" })).toMatchObject({ status: "ok" });
		expect(run.sim.chat.sent).toHaveLength(1);
	} finally {
		await run.stop();
	}
});
