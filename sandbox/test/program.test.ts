import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { type ControlLoss } from "../src/bridge/port.ts";
import { controlSessionId } from "../src/bridge/ids.ts";
import { systemClock } from "../src/bridge/clock.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { unshare, pinnedPodman, checkPodman, imageRef, launch } from "../src/launcher.ts";
import { type LaunchProgram, runProgram } from "../src/program.ts";
import { MCSDK_DIR, readTrace, SIM_SET, statePodman } from "./support.ts";
import sandboxImage from "../image.json";

const IMAGE = process.env.LAMO_SANDBOX_BUN_IMAGE ?? `${sandboxImage.name}:${sandboxImage.tag}`;

const skipReason = async (): Promise<string | null> => {
	if (pinnedPodman().isErr()) return "the pinned Podman binary is unavailable; run inside nix develop";

	if ((await checkPodman(process.env)).isErr()) return null;

	return (await statePodman(["image", "exists", IMAGE])).code === 0 ? null : `image ${IMAGE} is not in the launcher's store; build and load it as described in sandbox/README.md`;
};

const skip = await skipReason();

if (skip !== null) console.warn(`SKIPPED program container tests: ${skip}`);

const WALK = `import { mcsdk } from "mcsdk";

await mcsdk.core.takeControl();
const results = [];
results.push(await mcsdk.core.observe());
results.push(await mcsdk.core.look({ yaw: 90, pitch: 0 }));
results.push(await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 1000 }));
results.push(await mcsdk.core.say("hello from the sandbox"));
console.log(JSON.stringify(results.map((r) => (r.isOk() ? Object.keys(r.value).sort() : r.error))));
`;

const DIES = `import { mcsdk } from "mcsdk";

await mcsdk.core.takeControl();
void mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 8000 });
await Bun.sleep(1500);
process.exit(3);
`;

const CRAFT = `import { mcsdk } from "mcsdk";

const { core } = mcsdk;
await core.takeControl();
const look = async () => {
	const seen = await core.observe();

	if (seen.isErr()) throw new Error(seen.error.kind);

	return seen.value;
};
const results = [await core.interact({ key: "inventory" })];

await Bun.sleep(300);
const open = await look();
const log = open.slots.find((slot) => (slot.group === "hotbar" || slot.group === "inventory") && slot.item !== undefined && slot.item.name.endsWith("Log"));
const screen = open.screen?.id ?? 0;

results.push(await core.gui.click({ target: { group: log?.group ?? "hotbar", index: log?.index ?? 0 }, screen }));
results.push(await core.gui.click({ target: { group: "crafting", index: 0 }, screen }));
await Bun.sleep(300);
results.push(await core.gui.click({ target: { group: "result", index: 0 }, shift: true, screen }));
results.push(await core.interact({ key: "close-screen" }));
await Bun.sleep(300);
console.log(JSON.stringify({ kind: open.screen?.kind, log, results: results.map((r) => r.isOk()), after: (await look()).screen?.kind }));
`;

const DECODES = `import { mcsdk } from "mcsdk";
import { Result } from "better-result";
import sharp from "sharp";

const seen = await mcsdk.core.observe({ pixels: true });

if (seen.isErr()) throw new Error(seen.error.kind);
const { png, pixels } = seen.value;
const decoded = await Result.tryPromise(() => sharp(Buffer.from(png, "base64")).ensureAlpha().raw().toBuffer({ resolveWithObject: true }));

if (decoded.isErr()) throw decoded.error;
const { data, info } = decoded.value;
const same = info.width === pixels.width && info.height === pixels.height && Buffer.compare(data, Buffer.from(pixels.rgba)) === 0;

console.log(JSON.stringify({ same, width: info.width, height: info.height, sharp: sharp.versions }));
process.exit(same ? 0 : 1);
`;

/** The real launcher, noting when each container exited. */
const noting =
	(exits: number[]): LaunchProgram =>
	async (spec) => {
		const container = await launch(spec, "inherit");

		if (container.isOk()) void container.value.proc.exited.then(() => exits.push(performance.now()));

		return container;
	};

/** Runs `source` with `program run` against the simulator, and notes when keys were held and when the container exited. */
const runSource = async (root: string, run: string, source: string, world: World = new World(), framePng?: Uint8Array) => {
	const sim = new GameSim({ clock: systemClock, world, framePng });
	const program = join(root, `${run}.ts`);
	const heldAt: number[] = [];
	const exits: number[] = [];

	writeFileSync(program, source);
	void sim.start();

	const sampler = setInterval(() => {
		if (sim.heldKeys.length > 0) heldAt.push(performance.now());
	}, 5);

	const ran = await runProgram({ runsRoot: root, run, program, image: imageRef(IMAGE).unwrap(), port: sim, clock: systemClock, launch: noting(exits), set: SIM_SET });

	clearInterval(sampler);
	sim.stop();

	return { sim, ran, heldAt, exitedAt: exits[0] ?? 0 };
};

describe.skipIf(skip !== null)(skip === null ? "programs in the sandbox container, through the broker" : `programs in the sandbox container [SKIPPED: ${skip}]`, () => {
	let root = "";

	beforeAll(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "program-test-")));
	});

	afterAll(async () => {
		(await unshare(["rm", "-rf", root])).unwrap();
	});

	test("program run runs the program with bun run; it imports mcsdk, takes control, observes, looks, walks and says a line; each input is applied and traced under its execution", async () => {
		const { sim, ran } = await runSource(root, "walk", WALK);
		const { code, layout } = ran.unwrap();
		const lines = readTrace(layout.trace);
		const executions = lines.filter((line) => line.kind === "execution");
		const execution = executions[0];
		const actions = lines.filter((line) => line.kind === "game-action");

		expect(code).toBe(0);
		expect(executions).toHaveLength(1);
		expect(execution).toMatchObject({ parent: null, attrs: { program: "/work/program.ts", source: new Bun.CryptoHasher("sha256").update(WALK).digest("hex") } });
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
		const { code, layout } = ran.unwrap();
		const clicks = readTrace(layout.trace).filter((line) => line.kind === "game-action" && line.name === "gui.click");

		expect(code).toBe(0);
		expect(world.taps).toEqual(["inventory", "close_screen"]);
		expect(world.clicks.map(({ at, modifier }) => [at, modifier])).toEqual([
			[{ slot: 36 }, "none"],
			[{ slot: 1 }, "none"],
			[{ slot: 0 }, "shift"],
		]);
		expect(clicks.map((line) => line.status)).toEqual(["ok", "ok", "ok"]);
		expect(world.screen).toBe("game");
	}, 120_000);

	test("a program decodes the observation's PNG with the vendored sharp to the pixels the broker decodes, under the container's limits; the manifest lists the vendored libraries", async () => {
		const frame = new PNG({ width: 854, height: 480 });

		for (let i = 0; i < frame.data.length; i++) frame.data[i] = (i * 2654435761) >>> 24;
		const { ran } = await runSource(root, "decodes", DECODES, new World(), PNG.sync.write(frame));
		const { code, layout } = ran.unwrap();
		const manifest = JSON.parse(readFileSync(layout.manifest, "utf8"));
		const pinned = JSON.parse(readFileSync(join(MCSDK_DIR, "package.json"), "utf8")).dependencies;

		expect(code).toBe(0);
		expect(manifest.versions.sdkLibraries).toMatchObject(pinned);
		expect(manifest.versions.podman).toBe(Bun.spawnSync([pinnedPodman().unwrap(), "--version"]).stdout.toString().trim());
	}, 120_000);

	test("permanent control loss kills a running program and records an infrastructure failure", async () => {
		const loss = Promise.withResolvers<ControlLoss>();
		const sim = Object.assign(new GameSim({ clock: systemClock, world: new World() }), { controlLost: loss.promise });
		const program = join(root, "control-lost.ts");
		writeFileSync(program, "await Bun.sleep(60000);\n");
		void sim.start();

		try {
			const ran = await runProgram({ runsRoot: root, run: "control-lost", program, image: imageRef(IMAGE).unwrap(), port: sim, clock: systemClock, set: SIM_SET }, () => {
				loss.resolve({ session: controlSessionId("expired"), at: Date.now(), expiresAt: Date.now(), reason: "test lease expired" });
			});

			expect(ran.isErr()).toBe(true);
			expect(JSON.parse(readFileSync(join(root, "control-lost", "records", "manifest.json"), "utf8"))).toMatchObject({
				status: "finished",
				outcome: { failed: expect.stringContaining("control session lost"), infrastructure: { kind: "control-lost", session: "expired" } },
			});
		} finally {
			sim.stop();
		}
	}, 20_000);

	test("a program that exits in the middle of a move lets go of the keys within one lease", async () => {
		const { ran, heldAt, exitedAt } = await runSource(root, "dies", DIES);

		expect(ran.unwrap().code).toBe(3);
		expect(heldAt.length).toBeGreaterThan(0);
		expect(Math.max(...heldAt) - exitedAt).toBeLessThan(250);
	}, 120_000);
});
