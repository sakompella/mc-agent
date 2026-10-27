import { expect, test } from "bun:test";
import { appendFile, lstat, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { frozenRoots } from "../src/compare/frozen.ts";
import { rootsOf } from "../src/compare/server.ts";

/** When a frame was observed, which the viewer reads from its blob's modification time. */
const OBSERVED = new Date(1_000_000_000);

const mtimeMs = async (path: string): Promise<number> => Math.floor((await stat(path)).mtimeMs);

const run = async (logs: string, id: string, manifest: { readonly startedAt?: string; readonly endedAt?: string }): Promise<void> => {
	await mkdir(join(logs, "programming-runs", id, "records"), { recursive: true });
	await mkdir(join(logs, "runs", id), { recursive: true });
	await writeFile(join(logs, "programming-runs", id, "records", "manifest.json"), JSON.stringify(manifest));
	await writeFile(join(logs, "programming-runs", id, "control.jsonl"), "first\n");
	await mkdir(join(logs, "programming-runs", id, "records", "blobs"));
	await writeFile(join(logs, "programming-runs", id, "records", "blobs", "frame"), "png");
	await utimes(join(logs, "programming-runs", id, "records", "blobs", "frame"), OBSERVED, OBSERVED);
	await utimes(join(logs, "programming-runs", id, "records", "blobs"), OBSERVED, OBSERVED);
	await writeFile(join(logs, "runs", id, "events.jsonl"), "first\n");
};

test("a live run is read from a copy that stops growing and keeps its files' times, a finished one in place, and the copy goes with the scope", async () => {
	const logs = await mkdtemp(join(tmpdir(), "compare-frozen-test-"));
	await run(logs, "live", { startedAt: "2026-10-26T10:00:00.000Z" });
	await run(logs, "ended", { startedAt: "2026-10-26T10:00:00.000Z", endedAt: "2026-10-26T10:05:00.000Z" });
	await mkdir(join(logs, "papercuts"));
	await mkdir(join(logs, "run-summaries"));

	try {
		const scratch = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { roots, live } = yield* frozenRoots(logs);

					yield* Effect.promise(async () => {
						await appendFile(join(logs, "programming-runs", "live", "control.jsonl"), "second\n");
						await appendFile(join(logs, "runs", "live", "events.jsonl"), "second\n");
						expect([...live]).toEqual(["live"]);
						expect(await readFile(join(roots.runs, "live", "control.jsonl"), "utf8")).toBe("first\n");
						expect(await readFile(join(roots.evals, "live", "events.jsonl"), "utf8")).toBe("first\n");
						expect((await lstat(join(roots.runs, "ended"))).isSymbolicLink()).toBe(true);

						for (const path of ["records/blobs/frame", "records/blobs"]) expect(await mtimeMs(join(roots.runs, "live", path))).toBe(OBSERVED.getTime());
						expect(await readFile(join(roots.runs, "ended", "records", "manifest.json"), "utf8")).toContain("endedAt");
					});

					return roots.runs;
				}),
			),
		);

		expect(
			await lstat(scratch).then(
				() => true,
				() => false,
			),
		).toBe(false);
	} finally {
		await rm(logs, { recursive: true, force: true });
	}
});

test("a root with no live run is read in place", async () => {
	const logs = await mkdtemp(join(tmpdir(), "compare-frozen-test-"));
	await run(logs, "ended", { endedAt: "2026-10-26T10:05:00.000Z" });

	try {
		const { roots } = await Effect.runPromise(Effect.scoped(frozenRoots(logs)));
		expect(roots).toEqual(rootsOf(logs));
	} finally {
		await rm(logs, { recursive: true, force: true });
	}
});
