import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSettings, withEnvironment } from "@lamo/tools/site";
import { Console, Effect, Layer, Redacted, Result } from "effect";
import { FetchHttpClient } from "effect/http";
import { refine, RefineFailed, RefineModel } from "./refine.ts";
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

/** After a scored run whose spec has `agent.library.refine`, refines the library from the run's directory; a refine that fails is reported, and the run's record stands. */
export const refineAfterRun = (spec: LoadedSpec, runDir: string, root: string) => {
	const library = spec.agent.library;

	if (library?.refine !== true) return Effect.void;

	return refine(library.repo, [runDir]).pipe(
		Effect.flatMap((refined) =>
			Console.error(
				`refine of ${library.repo} from ${runDir}: ${refined.commit ?? "no commit"}; ${[...refined.harvested, ...refined.verdicts].map(({ edit, refused }) => `${edit.op} ${edit.path}${refused === null ? "" : ` refused: ${refused}`}`).join("; ") || "no edits"}`,
			),
		),
		Effect.provide(refineModelLayer(join(root, ".env"))),
		Effect.catch((error) => Console.error(`refine of ${library.repo} from ${runDir} failed: ${error.message}`)),
	);
};
