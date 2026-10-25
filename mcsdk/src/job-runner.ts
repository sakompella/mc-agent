import { readFileSync } from "node:fs";
import type { SourceReport } from "./execution.ts";
import { mcsdk } from "./index.ts";

/**
 * Runs one job's program in the sandbox: `bun run job-runner.ts PROGRAM ARGS CONTROL`, PROGRAM an absolute path, ARGS the job's arguments as JSON and CONTROL `take` when the job takes control before its program runs.
 * It reads the program once, writes that text as the first line of stdout (a `SourceReport`) and runs exactly those bytes, so the source the runtime keeps is the code that ran even if the file changes meanwhile.
 * The program sees `process.argv` as if bun ran it directly, `[bun, PROGRAM, ARGS]`. SIGTERM ends it, since the job is the container's first process, which ignores a signal it has no handler for.
 */
const [program = "", args = "null", control = ""] = process.argv.slice(2);

const report: SourceReport = { source: readFileSync(program, "utf8") };

process.stdout.write(`${JSON.stringify(report)}\n`);

const exactly = new RegExp(`^${program.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`);

Bun.plugin({ name: "mcsdk-job", setup: (build) => void build.onLoad({ filter: exactly }, () => ({ contents: report.source, loader: "ts" })) });

process.on("SIGTERM", () => process.exit(143));

process.argv.splice(1, 4, program, args);

if (control === "take") {
	const taken = await mcsdk.core.takeControl();

	if (!taken.ok) throw new Error(`the job could not take control: ${taken.error.kind}`);
}

await import(program);
