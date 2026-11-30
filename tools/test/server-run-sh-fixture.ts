import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const REPO = join(import.meta.dir, "..", "..");

export const RUN_SH = join(REPO, "server", "run.sh");

export const SITE = { MC_SERVER_HOST: "127.0.0.1", MC_SERVER_PORT: "25566", MC_RCON_PORT: "25576", MC_RCON_PASSWORD: "s3cret-for-tests" };

export const pinned = (name: string): string => new RegExp(`^${name}=(\\S+)`, "m").exec(readFileSync(RUN_SH, "utf8"))?.[1] ?? "";

export const [PAPER_SHA256, COREPROTECT_SHA256, BLUEMAP_SHA256] = [pinned("PAPER_SHA256"), pinned("COREPROTECT_SHA256"), pinned("BLUEMAP_SHA256")];

export const siteEnv = (values: Readonly<Record<string, string>>): string =>
	Object.entries(values)
		.map(([key, value]) => `${key}=${value}\n`)
		.join("");

export const modeOf = (path: string): number => statSync(path).mode & 0o777;

const scratch: Array<string> = [];

/** Removes the directories `temporary` made since the last call; each test file runs it after each test. */
export const removeTemporaries = (): void => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
};

export const temporary = (): string => {
	const directory = mkdtempSync(join(tmpdir(), "server-run-sh-"));

	scratch.push(directory);

	return directory;
};
