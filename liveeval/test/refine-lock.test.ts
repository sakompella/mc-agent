import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { harvest, initLibrary } from "../src/refine.ts";

/** A harvest of no runs, which needs the library's lock and changes nothing, given up after `time`. */
const locked = (repo: string, time: `${number} seconds`) => Effect.runPromiseExit(harvest(repo, []).pipe(Effect.timeout(time)));

test("a harvest waits while another process refines the library, and goes on once that process is killed (#345)", async () => {
	const repo = join(mkdtempSync(join(tmpdir(), "refine-lock-")), "library");

	await Effect.runPromise(initLibrary(repo));
	const other = Bun.spawn(["bun", join(import.meta.dir, "held-refine.ts"), repo], { stdout: "pipe", stderr: "inherit" });

	try {
		await other.stdout.getReader().read();
		expect(Exit.isFailure(await locked(repo, "1 seconds"))).toBe(true);
		other.kill("SIGKILL");
		await other.exited;
		expect(await locked(repo, "5 seconds")).toEqual(Exit.succeed({ commit: null, runs: [], kept: [] }));
	} finally {
		other.kill("SIGKILL");
		rmSync(join(repo, ".."), { recursive: true, force: true });
	}
});

test("a harvest into a directory that is no library fails at once and leaves it as it was", async () => {
	const directory = mkdtempSync(join(tmpdir(), "refine-lock-"));

	try {
		expect(String(await locked(directory, "2 seconds"))).toContain("is not a library");
		expect([...new Bun.Glob("**").scanSync({ cwd: directory, dot: true, onlyFiles: false })]).toEqual([]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
