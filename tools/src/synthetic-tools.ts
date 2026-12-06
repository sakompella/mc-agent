import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Console, Effect } from "effect";
import { Command } from "effect/cli";
import { BASH_WAIT_MS } from "../../sandbox/src/bash.ts";
import { bashDeclaration } from "../../sandbox/src/main-loop/bash-tool.ts";
import { fileToolDeclarations } from "../../sandbox/src/main-loop/file-tools.ts";
import { TASK_DECLARATION } from "../../sandbox/src/main-loop/task-tool.ts";
import { declared } from "./distill/protocol.ts";
import { CHECKOUT, runTool } from "./tool.ts";

/** Where `training/synthetic.py` reads the tool declaration of its examples. */
export const TOOLS_JSON = join(CHECKOUT, "training", "scenes", "tools.json");

/**
 * The tool declaration of a teacher run's main conversation, as the exporter writes it (`declared`): `read`, `write`, `edit`, `bash` and `task` as the main loop
 * declares them for a run with frames off, the default bash wait and no act tool. The list and its order mirror `mainTools` in `sandbox/src/main-loop.ts`;
 * the descriptions and parameters are the tools' own. Indented, so a change reads as a diff.
 */
export const toolsJson = (): string => `${JSON.stringify(declared([...fileToolDeclarations(false, true), bashDeclaration(BASH_WAIT_MS), TASK_DECLARATION]), null, 1)}\n`;

const command = Command.make("synthetic-tools", {}, () =>
	Effect.gen(function* () {
		writeFileSync(TOOLS_JSON, toolsJson());
		yield* Console.log(`wrote ${TOOLS_JSON}`);
	}),
).pipe(Command.withDescription("Writes training/scenes/tools.json, the synthetic pack's tool declaration, from the main loop's tool definitions."));

if (import.meta.main) runTool(Command.run(command, { version: "0.0.0" }));
