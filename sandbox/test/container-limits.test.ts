import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { limitsEnforced, watchLimits } from "../src/container-limits.ts";
import { RESOURCE_LIMITS } from "../src/resource-limits.ts";
import { waitUntil } from "./broker-support.ts";

/** What the limits watch reads of a container's podman process; the test sets `exitCode` as the process exits. */
type PodmanProcess = { exitCode: number | null; signalCode: null; exited: Promise<number> };

/**
 * A running container's podman process, which exits when `exit` is called, and a podman that prints `usage` for every command and counts its calls.
 * `exit` ends the watch and removes the container's files, once however often it is called, so a test calls it in `finally`.
 */
const container = (usage: string) => {
	const root = mkdtempSync(join(tmpdir(), "container-limits-"));
	const cgroup = join(root, "cgroup");
	const podman = join(root, "podman");
	const calls = join(root, "calls");
	let exit: (code: number) => void = () => undefined;
	const proc: PodmanProcess = { exitCode: null, signalCode: null, exited: new Promise<number>((resolve) => (exit = resolve)) };
	let kills = 0;

	mkdirSync(cgroup);
	mkdirSync(join(root, "config"));
	writeFileSync(podman, `#!/bin/sh\necho >> '${calls}'\nprintf '%s' '${usage}'\n`);
	chmodSync(podman, 0o755);

	const ending = {
		kill: async () => {
			kills += 1;
		},
		killedByLauncher: () => kills > 0,
		configDir: join(root, "config"),
	};

	const { infrastructure } = watchLimits(proc, cgroup, join(root, "work"), { podman, env: {}, name: "lamo-sandbox-test" }, ending);

	return {
		cgroup,
		kills: () => kills,
		samples: () => (existsSync(calls) ? readFileSync(calls, "utf8").length : 0),
		exit: async (code: number) => {
			if (proc.exitCode === null) {
				proc.exitCode = code;
				exit(code);
			}

			const ended = await infrastructure;

			rmSync(root, { recursive: true, force: true });

			return ended;
		},
	};
};

test("a cgroup that lets the container swap does not enforce the limits", () => {
	const cgroup = mkdtempSync(join(tmpdir(), "container-limits-"));
	const { memoryBytes, pids, cpus } = RESOURCE_LIMITS;
	const files = { "memory.max": `${memoryBytes}`, "memory.swap.max": "0", "pids.max": `${pids}`, "cpu.max": `${cpus * 100_000} 100000` };

	try {
		for (const [name, value] of Object.entries(files)) writeFileSync(join(cgroup, name), `${value}\n`);
		expect(limitsEnforced(cgroup)).toBe(true);
		writeFileSync(join(cgroup, "memory.swap.max"), "max\n");
		expect(limitsEnforced(cgroup)).toBe(false);
	} finally {
		rmSync(cgroup, { recursive: true, force: true });
	}
});

test("a workspace measurement that keeps failing is reported once and kills nothing; a limit hit kills the container", async () => {
	const errors = spyOn(console, "error").mockImplementation(() => undefined);
	const running = container("not json");
	const reports = () => errors.mock.calls.flat().filter((line) => String(line).includes("cannot measure the workspace of lamo-sandbox-test")).length;

	try {
		await waitUntil(() => running.samples() >= 3, 3 * RESOURCE_LIMITS.workspaceSampleMs + 2000);
		expect(reports()).toBe(1);
		expect(running.kills()).toBe(0);
		writeFileSync(join(running.cgroup, "pids.events"), "max 3\n");
		await waitUntil(() => running.kills() > 0);
		expect(await running.exit(137)).toEqual({ kind: "ResourceLimit", resource: "pids" });
	} finally {
		await running.exit(137);
		errors.mockRestore();
	}
});

test("a workspace past its soft limit kills the container", async () => {
	const running = container(JSON.stringify({ bytes: RESOURCE_LIMITS.workspaceSoftBytes + 1, entries: 1 }));

	try {
		await waitUntil(() => running.kills() > 0);
		expect(await running.exit(137)).toEqual({ kind: "ResourceLimit", resource: "workspace" });
	} finally {
		await running.exit(137);
	}
});
