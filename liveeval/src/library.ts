import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseSettings, withEnvironment } from "@lamo/tools/site";
import { Console, Effect, Layer, Redacted, Result } from "effect";
import { FetchHttpClient } from "effect/http";
import { harvest, refine, RefineModel } from "./refine.ts";
import { RefineFailed } from "./refine-failed.ts";
import { type LoadedSpec, SpecInvalid } from "./run-spec.ts";

/** The model the refine step asks unless told another: a strong model off the run's critical path (ADR-0050). */
export const REFINE_MODEL = { model: "claude-opus-5-5", effort: "high" } as const;

/** `spec` with its library's ref pinned to the commit it names now, so every player and every retry of the run starts with one snapshot (ADR-0050). */
export const pinLibrary = (spec: LoadedSpec, file: string): Result.Result<LoadedSpec, SpecInvalid> => {
	const library = spec.agent.library;

	if (library === undefined) return Result.succeed(spec);
	const ran = Bun.spawnSync(["git", "-C", library.repo, "rev-parse", "--verify", "--end-of-options", `${library.ref}^{commit}`], { stdout: "pipe", stderr: "pipe" });

	return ran.exitCode === 0
		? Result.succeed({ ...spec, agent: { ...spec.agent, library: { ...library, ref: ran.stdout.toString().trim() } } })
		: Result.fail(new SpecInvalid({ file, reason: `agent.library: ${library.ref} is not a commit of ${library.repo}: ${ran.stderr.toString().trim()}` }));
};

/** The refine model on the `anthropic` route of the env file `envFile` (the checkout's `.env`); the environment wins for the keys the file has. */
export const refineModelLayer = (envFile: string, model: string = REFINE_MODEL.model, effort: string = REFINE_MODEL.effort) =>
	Layer.unwrap(
		Effect.gen(function* () {
			const text = yield* Effect.try({ try: () => readFileSync(envFile, "utf8"), catch: () => new RefineFailed({ reason: `cannot read ${envFile}` }) });
			const settings = withEnvironment(yield* parseSettings("env", envFile, text), process.env);
			const base = settings.get("ANTHROPIC_BASE_URL");

			if (base === undefined || base === "") return yield* new RefineFailed({ reason: `${envFile} has no ANTHROPIC_BASE_URL` });

			return RefineModel.anthropic(base, Redacted.make(settings.get("ANTHROPIC_API_KEY") ?? ""), model, effort).pipe(Layer.provide(FetchHttpClient.layer));
		}),
	);

/** The library a run's leftovers are kept in when its spec names none: `~/lamo/library` (RUNBOOK.md, "Library"). */
export const DEFAULT_LIBRARY = join(homedir(), "lamo", "library");

/**
 * After every scored run: keeps what its agents left for later runs as candidates in its spec's library, else `DEFAULT_LIBRARY` (`harvest`), and with `agent.library.refine` also
 * refines the library from the run (`refine`). A library that does not exist is reported and skipped, and so is a step that fails; the run's record stands either way.
 */
export const keepAfterRun = (spec: LoadedSpec, runDir: string, root: string) => {
	const repo = spec.agent.library?.repo ?? DEFAULT_LIBRARY;

	if (!existsSync(join(repo, ".git"))) return Console.error(`no library at ${repo} (liveeval library init): what ${runDir} left is not kept`);

	const kept =
		spec.agent.library?.refine === true
			? refine(repo, [runDir]).pipe(
					Effect.map(
						(refined) =>
							`refine of ${repo} from ${runDir}: ${refined.commit ?? "no commit"}; ${refined.kept.length} candidates kept; ${refined.verdicts.map(({ edit, refused }) => `${edit.op} ${edit.path}${refused === null ? "" : ` refused: ${refused}`}`).join("; ") || "no edits"}`,
					),
					Effect.provide(refineModelLayer(join(root, ".env"))),
				)
			: harvest(repo, [runDir]).pipe(Effect.map((harvested) => `harvest into ${repo} from ${runDir}: ${harvested.commit ?? "nothing left"}; ${harvested.kept.length} candidates kept`));

	return kept.pipe(
		Effect.flatMap(Console.error),
		Effect.catch((error) => Console.error(`keeping ${runDir} in ${repo} failed: ${error.message}`)),
	);
};
