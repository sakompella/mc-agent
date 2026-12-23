import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { systemClock } from "./bridge/clock.ts";
import { Result } from "better-result";
import { checkoutImageInputs, staleImageRefusal } from "./image-inputs.ts";
import { imageRef, inspectImage, unshare } from "./launcher.ts";
import { runProgram } from "./program.ts";
import { RuntimeFailed } from "./runtime.ts";
import { readTraceFile, type TraceLine } from "./trace.ts";
import { GameSim } from "../test/sim/game-sim.ts";
import { type GroveBlock, World } from "../test/sim/world.ts";
import sandboxImage from "../image.json";

/** How long a skill may run before the check calls it a loop. A library skill's own defaults end well inside it. */
export const SKILL_CHECK_MS = 150_000;

/** Refusals that only a broken program gets in the simulator: game input sent without control, a request the broker cannot read, and a request before or in place of the SDK's hello. */
const BROKEN_REFUSALS = new Set(["no-control", "bad-json", "unknown-kind", "not-bound"]);

const brokenRefusal = (line: TraceLine): boolean => line.status === "refused" && (BROKEN_REFUSALS.has(String(line.attrs["code"])) || (line.name === "hello" && line.attrs["code"] === "bad-request"));

const IMAGE = `${sandboxImage.name}:${sandboxImage.tag}`;

/** Why the check cannot run in this checkout: its sandbox image is missing from the launcher's store or was built from other inputs; null when it can. */
export const checkUnavailable = async (image = IMAGE): Promise<string | null> => {
	const inspected = await inspectImage(imageRef(image).unwrap());

	if (inspected.isErr()) return `the sandbox image ${image} is not in this checkout's launcher store (${inspected.error.message}); build and load it (sandbox/README.md, "Images")`;

	return staleImageRefusal(image, inspected.value.inputs, checkoutImageInputs());
};

/** What the check saw: the program's exit code (null when it was stopped at the time limit), its requests, and why it is broken (none: it passes). */
export type SkillCheck = { readonly exit: number | null; readonly ms: number; readonly requests: number; readonly broken: readonly string[] };

/** Where the wrapper keeps an error the skill did not handle, in the workspace. */
const CRASH_FILE = ".skill-crash";

/** A skill's folder as the check gets it: the skill's file name, and the other files of its folder it may import, as `/library/skills` holds them. */
export type SkillFolder = { readonly name: string; readonly beside: ReadonlyArray<{ readonly name: string; readonly text: string }> };

const ALONE: SkillFolder = { name: "skill.ts", beside: [] };

/** Where the wrapper writes the skill's folder, in the workspace. */
const FOLDER = "/work/skill";

/**
 * The program the container runs: it writes the skill and its folder's other files into `FOLDER` and imports the skill, so an error the skill throws and does not handle is
 * written to `CRASH_FILE` before the program exits. A skill that ends with `process.exit` exits as it chose.
 */
const wrapper = (source: string, folder: SkillFolder): string => `import { mkdirSync, writeFileSync } from "node:fs";
const crashed = (error) => {
	writeFileSync("/work/${CRASH_FILE}", String(error instanceof Error ? (error.stack ?? error.message) : error).slice(0, 1000));
	console.error(error);
	process.exit(1);
};
process.on("uncaughtException", crashed);
process.on("unhandledRejection", crashed);
mkdirSync("${FOLDER}", { recursive: true });
for (const [name, text] of ${JSON.stringify([...folder.beside.map((file) => [file.name, file.text]), [folder.name, source]])}) writeFileSync(\`${FOLDER}/\${name}\`, text);
await import(${JSON.stringify(`${FOLDER}/${folder.name}`)}).catch(crashed);
`;

const tree = (x: number, z: number): GroveBlock[] => [
	{ name: "oak_log", x, z, height: 5 },
	{ name: "oak_leaves", x: x + 1, z, height: 6, floor: 3 },
	{ name: "oak_leaves", x: x - 1, z, height: 6, floor: 3 },
];

/** A small grove round the start, the player facing south in daylight with an empty inventory. */
const world = (): World => {
	const sim = new World();

	sim.grove = [...tree(8.5, 2.5), ...tree(3.5, -6.5), ...tree(14.5, -9.5), ...tree(9.5, -14.5), { name: "stone", x: 2.5, z: 3.5, height: 1 }];

	return sim;
};

/**
 * Runs `source`, a library skill, beside the other files of its `folder`, with no arguments as `program run` runs a program (`bun run` in the sandbox container, through the broker), against the game simulator in a small
 * grove with the crosshair, visible-surface and around reads on, and says whether it is broken: it throws an error it does not handle, runs past `ms`, or is refused game input
 * without control or a request the broker cannot read. The simulator cannot tell a good skill from a poor one; a skill that exits non-zero by its own choice passes. Fails when the
 * check itself cannot run (`checkUnavailable`), which says nothing about the skill.
 */
export const checkSkill = async (source: string, ms = SKILL_CHECK_MS, image = IMAGE, folder: SkillFolder = ALONE): Promise<Result<SkillCheck, RuntimeFailed>> => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "skill-check-")));
	const program = join(root, "skill-check.ts");
	const sim = new GameSim({ clock: systemClock, world: world(), crosshair: "world", visibleSurfaces: "world", around: "world" });
	const started = performance.now();
	let stopped = false;
	let timer: Timer | undefined;

	writeFileSync(program, wrapper(source, folder));
	void sim.start();

	try {
		const ran = await runProgram(
			{
				runsRoot: root,
				run: "skill",
				program,
				image: imageRef(image).unwrap(),
				port: sim,
				clock: systemClock,
				set: { player: "sim", server: null, client: null },
				reads: ["crosshair", "visibleSurfaces", "around"],
			},
			(kill) => {
				timer = setTimeout(() => {
					stopped = true;
					kill();
				}, ms);
			},
		);

		clearTimeout(timer);
		const took = Math.round(performance.now() - started);

		if (ran.isErr()) return Result.err(ran.error);
		const { layout, code } = ran.value;
		const lines = readTraceFile(layout.trace);
		const requests = lines.filter((line) => line.kind === "execution").reduce((sum, line) => sum + Number(line.attrs["requests"] ?? 0), 0);
		const refusals = [...new Set(lines.filter(brokenRefusal).map((line) => `${line.name}: ${String(line.attrs["code"])}`))];
		const crashFile = join(layout.savedWorkspace, CRASH_FILE);
		const crash = existsSync(crashFile) ? readFileSync(crashFile, "utf8") : null;

		const broken = [
			...(stopped ? [`did not exit within ${ms / 1000} s`] : []),
			...(crash === null ? [] : [`threw an error it did not handle: ${crash.split("\n")[0]}`]),
			...refusals.map((refusal) => `was refused ${refusal}`),
		];

		return Result.ok({ exit: stopped ? null : code, ms: took, requests, broken });
	} finally {
		sim.stop();
		await unshare(["rm", "-rf", root]);
	}
};

/** `bun src/skill-check.ts SKILL.ts` prints the check of one skill, beside the other `.ts` files of its folder, as JSON; `--ready` checks only that the check can run. Either exits 1 with the reason when the check cannot run. */
if (import.meta.main) {
	const file = process.argv[2];

	if (file === undefined) {
		console.error("usage: bun src/skill-check.ts SKILL.ts | --ready");
		process.exit(2);
	}

	const unavailable = await checkUnavailable();

	if (unavailable !== null) {
		console.error(unavailable);
		process.exit(1);
	}

	if (file !== "--ready") {
		const beside = readdirSync(dirname(file)).flatMap((name) => (name.endsWith(".ts") && name !== basename(file) ? [{ name, text: readFileSync(join(dirname(file), name), "utf8") }] : []));
		const checked = await checkSkill(readFileSync(file, "utf8"), SKILL_CHECK_MS, IMAGE, { name: basename(file), beside });

		if (checked.isErr()) {
			console.error(`the check could not run: ${checked.error.message}`);
			process.exit(1);
		}

		console.log(JSON.stringify(checked.value));
	}
}
