import { Effect, Layer } from "effect";
import { refine, RefineModel } from "../src/refine.ts";

/** A refine of the library named on the command line whose model is asked, which it prints, and never answers: `refine-lock.test.ts` kills it there. */
const silent = Layer.succeed(
	RefineModel,
	RefineModel.of({
		name: "silent",
		ask: () =>
			Effect.andThen(
				Effect.sync(() => void process.stdout.write("asked\n")),
				Effect.never,
			),
	}),
);

await Effect.runPromise(refine(process.argv[2] ?? "", [], { typeErrors: () => "", simFailures: () => "" }).pipe(Effect.provide(silent)));
