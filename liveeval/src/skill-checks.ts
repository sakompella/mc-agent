import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import { failed, type RefineFailed } from "./refine-failed.ts";

/** This checkout, whose SDK the next runs get and whose sandbox checks a library skill. */
export const CHECKOUT = resolve(import.meta.dir, "..", "..");

/** The SDK a skill is checked against: its entry file, and the directory its own imports resolve in (a run's library bundle), or null for an SDK with its own `node_modules`. */
export type SkillSdk = { readonly entry: string; readonly libraries: string | null };

/** The SDK of this checkout, which the next runs get (`sandbox/README.md`). */
const CHECKOUT_SDK: SkillSdk = { entry: join(CHECKOUT, "mcsdk", "src", "index.ts"), libraries: null };

/** The SDK a run used, from its records (`records/sdk` and `records/sdk-libraries`); null when the records lack it. */
export const runSdk = (records: string): SkillSdk | null =>
	existsSync(join(records, "sdk", "src", "index.ts"))
		? { entry: join(records, "sdk", "src", "index.ts"), libraries: existsSync(join(records, "sdk-libraries")) ? join(records, "sdk-libraries") : null }
		: null;

const TSRS = join(CHECKOUT, "sandbox", "node_modules", ".bin", "tsrs");

const TYPE_ROOTS = join(CHECKOUT, "sandbox", "node_modules", "@types");

/** The compiler's `paths`: where `mcsdk` resolves, and for a run's recorded SDK, where every other import does. */
type ImportPaths = { mcsdk: string[]; "*"?: string[] };

/** A file a skill may import, at its path in the same tree as the skill's `SkillPlace.path`. */
export type SkillFile = { readonly path: string; readonly text: string };

/** Where a skill is checked: its own path, and the files beside it that it may import, as they lay in its run. */
export type SkillPlace = { readonly path: string; readonly beside: readonly SkillFile[] };

const ALONE: SkillPlace = { path: "skill.ts", beside: [] };

/** Writes the skill `source` and the files beside it into `dir`, each at its path. */
const writePlace = (dir: string, source: string, place: SkillPlace): void => {
	for (const file of [...place.beside, { path: place.path, text: source }]) {
		mkdirSync(dirname(join(dir, file.path)), { recursive: true });
		writeFileSync(join(dir, file.path), file.text);
	}
};

/**
 * The type errors of a skill at `place`, with the files beside it that it may import, checked against `sdk` (this checkout's unless given) as `/work/code/tsconfig.json` checks a
 * run's programs; empty when it checks.
 */
export const skillTypeErrors = (source: string, place: SkillPlace = ALONE, sdk: SkillSdk = CHECKOUT_SDK): string => {
	const dir = mkdtempSync(join(tmpdir(), "refine-skill-"));
	const paths: ImportPaths = { mcsdk: [sdk.entry] };

	if (sdk.libraries !== null) paths["*"] = [join(sdk.libraries, "*")];

	try {
		writePlace(dir, source, place);

		writeFileSync(
			join(dir, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					lib: ["ESNext"],
					target: "ESNext",
					module: "Preserve",
					moduleResolution: "bundler",
					moduleDetection: "force",
					allowImportingTsExtensions: true,
					noEmit: true,
					strict: true,
					skipLibCheck: true,
					typeRoots: [TYPE_ROOTS],
					types: ["bun"],
					paths,
				},
				files: [place.path],
			}),
		);
		const ran = Bun.spawnSync([TSRS, "--noEmit", "-p", dir], { stdout: "pipe", stderr: "pipe" });

		return ran.exitCode === 0 ? "" : `${ran.stdout.toString()}${ran.stderr.toString()}`.trim().slice(0, 2000);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

const SKILL_CHECK = join(CHECKOUT, "sandbox", "src", "skill-check.ts");

/** Runs the simulator check (`sandbox/src/skill-check.ts`) with `arg`, a skill's file or `--ready`; its exit code is 1 when the check cannot run. */
const runSkillCheck = (arg: string) => Bun.spawnSync([process.execPath, SKILL_CHECK, arg], { cwd: join(CHECKOUT, "sandbox"), stdout: "pipe", stderr: "pipe" });

/** Fails unless this checkout can run the simulator check (its sandbox image is loaded and current), so a refine or an add stops before any request rather than refusing skills for it. */
export const simCheckReady: Effect.Effect<void, RefineFailed> = Effect.suspend(() => {
	const ran = runSkillCheck("--ready");

	return ran.exitCode === 0 ? Effect.void : Effect.fail(failed(`the skill check cannot run: ${ran.stderr.toString().trim().slice(-1000)}`));
});

/**
 * Why a skill is broken when run in the game simulator (`sandbox/src/skill-check.ts`): it throws an error it does not handle, does not end within the check's time limit, or is
 * refused game input without control; empty when it is not. It runs at `place`, beside the files of its folder there. Throws when the check itself cannot run, which
 * `simCheckReady` rules out first.
 */
export const skillSimFailures = (source: string, place: SkillPlace): string => {
	const dir = mkdtempSync(join(tmpdir(), "refine-sim-"));

	try {
		writePlace(dir, source, place);
		const ran = runSkillCheck(join(dir, place.path));

		if (ran.exitCode !== 0) throw new Error(`the skill check could not run: ${ran.stderr.toString().trim().slice(-1000)}`);
		// SAFETY: a check that ran prints the `SkillCheck` (`sandbox/src/skill-check.ts`) as JSON on its last line.
		const { broken } = JSON.parse(ran.stdout.toString().trim().split("\n").at(-1) ?? "") as { broken: readonly string[] };

		return broken.join("; ");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

/** How a skill is checked: its type errors, and why it is broken in the game simulator; each "" when it passes. */
export type SkillChecks = { readonly typeErrors?: (source: string, place: SkillPlace) => string; readonly simFailures?: (source: string, place: SkillPlace) => string };
