import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { play } from "./play.ts";
import { readers } from "./readers.ts";
import { viewer } from "./viewer.ts";

const compare = Command.make("compare").pipe(
	Command.withDescription("Run the old and the new code on the same recorded runs and list every difference."),
	Command.withSubcommands([viewer, readers, play]),
);

Command.run(compare, { version: "0.0.0" }).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
