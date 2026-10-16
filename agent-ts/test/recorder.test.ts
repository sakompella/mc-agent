import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunRecorder, runDirectory } from "../src/recorder.ts";

const saved = process.env.LAMO_RUN_DIR;

afterEach(() => {
	if (saved === undefined) delete process.env.LAMO_RUN_DIR;
	else process.env.LAMO_RUN_DIR = saved;
});

test("a restarted agent pointed at its run directory by LAMO_RUN_DIR keeps what the first process wrote and appends to it", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-run-"));
	process.env.LAMO_RUN_DIR = dir;
	expect(runDirectory("/repo", "session")).toBe(dir);
	const first = new RunRecorder(dir, "session");
	const sha = first.saveFrame(new Uint8Array([1, 2, 3]));
	first.event("chat", { text: "before the restart" });
	first.call({ service: "main" });
	const second = new RunRecorder(runDirectory("/repo", "session"), "session");
	second.event("chat", { text: "after the restart" });
	second.call({ service: "main" });
	const lines = (file: string) => readFileSync(join(dir, file), "utf8").trim().split("\n");
	expect(lines("events.jsonl").map((l) => JSON.parse(l).text)).toEqual(["before the restart", "after the restart"]);
	expect(lines("calls.jsonl")).toHaveLength(2);
	expect(readFileSync(join(dir, "frames", `${sha.slice(0, 16)}.png`))).toHaveLength(3);
});
