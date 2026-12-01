import { expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchLimits } from "../src/container-limits.ts";
import { RESOURCE_LIMITS } from "../src/resource-limits.ts";
import { waitUntil } from "./broker-support.ts";

/** What the limits watch reads of a container's podman process; the test sets `exitCode` as the process exits. */
type PodmanProcess = { exitCode: number | null; signalCode: null; exited: Promise<number> };

/** A running container's podman process, which exits when `exit` is called, and a podman that prints `usage` for every command. */
const container = (usage: string) => {
	const root = mkdtempSync(join(tmpdir(), "container-limits-"));
	const cgroup = join(root, "cgroup");
	const podman = join(root, "podman");
	let exit: (code: number) => void = () => undefined;
	const proc: PodmanProcess = { exitCode: null, signalCode: null, exited: new Promise<number>((resolve) => (exit = resolve)) };
	let kills = 0;

	mkdirSync(cgroup);
	mkdirSync(join(root, "config"));
	writeFileSync(podman, `#!/bin/sh\nprintf '%s' '${usage}'\n`);
	chmodSync(podman, 0o755);

	const ending = {
		kill: async () => {
			kills += 1;
		},
		killedByLauncher: () => kills > 0,
		configDir: join(root, "config"),
	};

	const watched = watchLimits(proc, cgroup, join(root, "work"), { podman, env: {}, name: "lamo-sandbox-test" }, ending);

	return {
		cgroup,
		kills: () => kills,
		watched,
		exit: async (code: number) => {
			proc.exitCode = code;
			exit(code);
			const infrastructure = await watched.infrastructure;

			rmSync(root, { recursive: true, force: true });

			return infrastructure;
		},
	};
};

test("a workspace measurement that fails is reported and kills nothing; a limit hit kills the container", async () => {
	const errors = spyOn(console, "error").mockImplementation(() => undefined);

	try {
		const running = container("not json");

		await waitUntil(() => errors.mock.calls.flat().join(" ").includes("cannot measure the workspace of lamo-sandbox-test"));
		expect(running.kills()).toBe(0);
		writeFileSync(join(running.cgroup, "pids.events"), "max 3\n");
		await waitUntil(() => running.kills() > 0);
		expect(await running.exit(137)).toEqual({ kind: "ResourceLimit", resource: "pids" });
	} finally {
		errors.mockRestore();
	}
});

test("a workspace past its soft limit kills the container", async () => {
	const running = container(JSON.stringify({ bytes: RESOURCE_LIMITS.workspaceSoftBytes + 1, entries: 1 }));

	await waitUntil(() => running.kills() > 0);
	expect(await running.exit(137)).toEqual({ kind: "ResourceLimit", resource: "workspace" });
});
