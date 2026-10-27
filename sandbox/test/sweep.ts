import { afterAll } from "bun:test";
import { existsSync } from "node:fs";
import { LAUNCHER_STATE } from "../src/launcher.ts";
import { statePodman } from "./support.ts";

/** Every container in this checkout's launcher state belongs to a test run: nothing else starts containers here while the suite runs. */
export const sweepContainers = async (): Promise<void> => {
	if (!existsSync(LAUNCHER_STATE)) return;
	await statePodman(["rm", "--all", "--force", "--ignore", "--time", "0"]);
};

await sweepContainers();

afterAll(sweepContainers);

for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.once(signal, () => {
		void sweepContainers().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
	});
