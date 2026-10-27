import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnvironment, run } from "./fake-host.ts";

const SOURCE = join(import.meta.dir, "..", "guard", "guard.swift");

const onMac = process.platform === "darwin" && Bun.which("swiftc") !== null;

const directory = mkdtempSync(join(tmpdir(), "guard-"));

const binary = join(directory, "guard");

afterAll(() => rmSync(directory, { recursive: true, force: true }));

interface Event {
	readonly event: string;
	readonly power_off_seen?: boolean;
	readonly session_on_console?: unknown;
}

/** The guard built with its test hooks, failing the window list on the samples in `failing`. */
const guard = (failing: string, args: ReadonlyArray<string>) => {
	if (!Bun.file(binary).size) run(["swiftc", "-O", "-D", "GUARD_TEST_HOOKS", SOURCE, "-o", binary], cleanEnvironment());
	const log = join(directory, "guard.jsonl");

	rmSync(log, { force: true });
	const done = run([binary, "--sample-ms", "10", "--log", log, ...args], { ...cleanEnvironment(), GUARD_FAIL_WINDOW_LIST_SAMPLES: failing });

	const events: ReadonlyArray<Event> = readFileSync(log, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line));

	return { code: done.code, summary: JSON.parse(done.stdout), events };
};

test.skipIf(!onMac)(
	"a failed window list is logged once and counted while the guard keeps running",
	() => {
		const { code, summary, events } = guard("3-9", ["--deadline-ms", "0", "--", "sleep", "1"]);
		const failed = events.filter((event) => event.event === "window_list_failed");

		expect([code, summary.result]).toEqual([0, "child_exited"]);
		expect(summary.samples).toBeGreaterThan(9);
		expect(failed.length).toBe(1);
		expect(failed[0]?.power_off_seen).toBe(false);
		expect(failed[0]).toHaveProperty("session_on_console");
		expect([summary.window_list_failures, summary.window_list_failure_streaks]).toEqual([7, 1]);
		expect(events.filter((event) => event.event === "breach")).toEqual([]);
	},
	120_000,
);

test.skipIf(!onMac)(
	"other exit codes still fire while the window list keeps failing",
	() => {
		const everything = "1-1000000";
		const handshake = guard(everything, ["--deadline-ms", "0", "--handshake-file", join(directory, "never"), "--handshake-ms", "300", "--", "sleep", "5"]);

		expect([handshake.code, handshake.summary.result]).toEqual([33, "handshake_missing"]);
		expect(handshake.summary.window_list_failures).toBeGreaterThan(0);

		const deadline = guard(everything, ["--deadline-ms", "300", "--", "sleep", "5"]);

		expect([deadline.code, deadline.summary.result]).toEqual([20, "deadline"]);
	},
	120_000,
);
