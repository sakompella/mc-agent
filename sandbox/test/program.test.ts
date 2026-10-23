import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemClock } from "../../agent-ts/src/clock.ts";
import { GameSim } from "../../agent-ts/src/sim/game-sim.ts";
import { World } from "../../agent-ts/src/sim/world.ts";
import { checkPodman, imageRef } from "../src/launcher.ts";
import { runProgram } from "../src/program.ts";
import { readTrace, runIn, statePodman } from "./support.ts";

const IMAGE = process.env.LAMO_SANDBOX_BUN_IMAGE ?? "docker.io/oven/bun:1.4.2-alpine";

const skipReason = async (): Promise<string | null> => {
	if (Bun.which("podman", { PATH: process.env.PATH ?? "" }) === null) return "podman is not on PATH";

	if ((await checkPodman(process.env)).isErr()) return null;

	return (await statePodman(["image", "exists", IMAGE])).code === 0 ? null : `image ${IMAGE} is not in the launcher's store; run: podman pull ${IMAGE} && podman save --output bun.tar ${IMAGE} && bun src/cli.ts load bun.tar`;
};

const skip = await skipReason();

if (skip !== null) console.warn(`SKIPPED program container tests: ${skip}`);

const WALK = `import { mcsdk } from "mcsdk";

const results = [];
results.push(await mcsdk.core.observe());
results.push(await mcsdk.core.look({ yaw: 90, pitch: 0 }));
results.push(await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 1000 }));
results.push(await mcsdk.core.say("hello from the sandbox"));
console.log(JSON.stringify(results.map((r) => (r.ok ? Object.keys(r.value).sort() : r.error))));
`;

const DIES = `import { mcsdk } from "mcsdk";

void mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 8000 });
await Bun.sleep(1500);
process.exit(3);
`;

const CRAFT = `import { mcsdk } from "mcsdk";

const { core } = mcsdk;
const look = async () => {
	const seen = await core.observe();

	if (!seen.ok) throw new Error(seen.error.kind);

	return seen.value;
};
const results = [await core.interact({ key: "inventory" })];

await Bun.sleep(300);
const open = await look();
const log = open.slots.find((slot) => (slot.group === "hotbar" || slot.group === "inventory") && slot.item !== null && slot.item.name.endsWith("Log"));
const screen = open.screen?.id ?? 0;

results.push(await core.gui.click({ target: { group: log?.group ?? "hotbar", index: log?.index ?? 0 }, screen }));
results.push(await core.gui.click({ target: { group: "crafting", index: 0 }, screen }));
await Bun.sleep(300);
results.push(await core.gui.click({ target: { group: "result", index: 0 }, shift: true, screen }));
results.push(await core.interact({ key: "close-screen" }));
await Bun.sleep(300);
console.log(JSON.stringify({ kind: open.screen?.kind, log, results: results.map((r) => r.ok), after: (await look()).screen?.kind }));
`;

/** Runs `source` as the run's program against the simulator, and notes when keys were held and when the container exited. */
const runSource = async (root: string, run: string, source: string, world: World = new World()) => {
	const sim = new GameSim({ clock: systemClock, world });
	const program = join(root, `${run}.ts`);
	const heldAt: number[] = [];
	let exitedAt = 0;

	writeFileSync(program, source);
	void sim.start();

	const sampler = setInterval(() => {
		if (sim.heldKeys.length > 0) heldAt.push(performance.now());
	}, 5);

	const ran = await runProgram({ runsRoot: root, run, program, image: imageRef(IMAGE).unwrap(), port: sim, clock: systemClock, stdio: "pipe" }, (proc) => {
		void proc.exited.then(() => {
			exitedAt = performance.now();
		});
	});

	clearInterval(sampler);
	sim.stop();

	return { sim, ran, heldAt, exitedAt };
};

describe.skipIf(skip !== null)(skip === null ? "a program in the sandbox container, through the broker" : `a program in the sandbox container [SKIPPED: ${skip}]`, () => {
	let root = "";

	beforeAll(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "program-test-")));
	});

	afterAll(async () => {
		await runIn(["podman", "unshare", "rm", "-rf", root]);
		rmSync(root, { recursive: true, force: true });
	});

	test("imports mcsdk, observes, looks, walks and says a line; each input is applied and traced under its execution", async () => {
		const { sim, ran } = await runSource(root, "walk", WALK);
		const { exitCode, layout } = ran.unwrap();
		const lines = readTrace(layout.trace);
		const execution = lines.find((line) => line.kind === "execution");
		const actions = lines.filter((line) => line.kind === "game-action");

		expect(exitCode).toBe(0);
		expect(actions.map((line) => [line.name, line.status])).toEqual([
			["look", "ok"],
			["move", "ok"],
			["say", "ok"],
		]);
		expect(actions.every((line) => line.parent === execution?.span && line.execution === execution?.execution)).toBe(true);
		expect(actions.find((line) => line.name === "move")?.attrs).toMatchObject({ forward: 1, durationMs: 1000, ended: "duration", appliedAt: expect.any(Number) });
		expect(lines.some((line) => line.kind === "observation" && line.status === "ok")).toBe(true);
		expect(sim.applied.some((applied) => applied.kind === "look")).toBe(true);
		expect(sim.chat.sent.map((sent) => sent.text)).toEqual(["hello from the sandbox"]);
		expect(sim.heldKeys).toEqual([]);
	}, 120_000);

	test("a program opens the inventory, clicks a log into the 2x2 grid by its group, shift-clicks the result and closes the inventory", async () => {
		const world = new World();

		world.wood = 2;
		const { ran } = await runSource(root, "craft", CRAFT, world);
		const { exitCode, layout } = ran.unwrap();
		const clicks = readTrace(layout.trace).filter((line) => line.kind === "game-action" && line.name === "gui.click");

		expect(exitCode).toBe(0);
		expect(world.taps).toEqual(["inventory", "close_screen"]);
		expect(world.clicks.map(({ at, modifier }) => [at, modifier])).toEqual([
			[{ slot: 36 }, "none"],
			[{ slot: 1 }, "none"],
			[{ slot: 0 }, "shift"],
		]);
		expect(clicks.map((line) => line.status)).toEqual(["ok", "ok", "ok"]);
		expect(world.screen).toBe("game");
	}, 120_000);

	test("a program that exits in the middle of a move lets go of the keys within one lease", async () => {
		const { ran, heldAt, exitedAt } = await runSource(root, "dies", DIES);

		expect(ran.unwrap().exitCode).toBe(3);
		expect(heldAt.length).toBeGreaterThan(0);
		expect(Math.max(...heldAt) - exitedAt).toBeLessThan(250);
	}, 120_000);
});
