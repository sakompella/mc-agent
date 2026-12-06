import { afterAll } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "better-result";
import { LAUNCHER_STATE, TEST_LABEL_KEY, TEST_SUITE_ENV, unshare } from "../src/launcher.ts";
import { statePodman } from "./support.ts";

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);

		return true;
	} catch {
		return false;
	}
};

process.env[TEST_SUITE_ENV] = String(process.pid);

/** The suite's temporary directory, the TMPDIR of its tests and of what they start, so what a failed or stopped test left there goes with it. */
const suiteTmp = mkdtempSync(join(tmpdir(), "lamo-"));

process.env.TMPDIR = suiteTmp;

/** Removes the suite's temporary directory; what containers' subordinate users own there only `podman unshare` can remove. */
const removeSuiteTmp = async (): Promise<void> => {
	if (Result.try(() => rmSync(suiteTmp, { recursive: true, force: true })).isOk()) return;
	(await unshare(["rm", "-rf", suiteTmp])).unwrap();
};

/** Removes the containers this suite started, and those of earlier suites whose process is gone. Containers without the test label, a live run's among them, stay. */
export const sweepContainers = async (): Promise<void> => {
	if (!existsSync(LAUNCHER_STATE)) return;
	const listed = await statePodman(["ps", "--all", "--filter", `label=${TEST_LABEL_KEY}`, "--format", `{{.Names}} {{index .Labels "${TEST_LABEL_KEY}"}}`]);

	const ours = listed.stdout.split("\n").flatMap((line) => {
		const [name = "", suite = ""] = line.split(" ");

		return name !== "" && (Number(suite) === process.pid || !alive(Number(suite))) ? [name] : [];
	});

	if (ours.length > 0) await statePodman(["rm", "--force", "--ignore", "--time", "0", ...ours]);
};

await sweepContainers();

afterAll(async () => {
	await sweepContainers();
	await removeSuiteTmp();
});

for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.once(signal, () => {
		void sweepContainers()
			.then(removeSuiteTmp)
			.finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
	});
