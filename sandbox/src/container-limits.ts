import { readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Result } from "better-result";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { podmanOutput } from "./podman-host.ts";
import { type InfrastructureResult, RESOURCE_LIMITS } from "./resource-limits.ts";

/** What the limits watch reads of a container's podman process. */
type PodmanProcess = Pick<Bun.Subprocess, "exitCode" | "exited" | "signalCode">;

/** The podman binary and environment a container was started with, and its name. */
type Started = { podman: string; env: Record<string, string>; name: string };

/** Waits up to 10 s, while podman runs, for the container's cgroup to have its memory limit; answers the cgroup's path, empty when none was found. */
export const containerCgroup = async (proc: PodmanProcess, { podman, env, name }: Started): Promise<string> => {
	let cgroupPath = "";
	const deadline = Date.now() + 10_000;

	while (proc.exitCode === null && Date.now() < deadline) {
		const inspected = await podmanOutput(podman, env, ["inspect", "--format", "{{.State.CgroupPath}}", name]);

		if (inspected.isOk() && inspected.value.trim().startsWith("/")) {
			cgroupPath = join("/sys/fs/cgroup", inspected.value.trim());

			if (Result.try(() => statSync(join(cgroupPath, "memory.max")).isFile()).unwrapOr(false)) break;
		}

		await Bun.sleep(10);
	}

	return cgroupPath;
};

/** Whether the cgroup enforces the container's memory and process limits. */
export const limitsEnforced = (cgroupPath: string): boolean =>
	Result.try(
		() =>
			readFileSync(join(cgroupPath, "memory.max"), "utf8").trim() === String(RESOURCE_LIMITS.memoryBytes) && readFileSync(join(cgroupPath, "pids.max"), "utf8").trim() === String(RESOURCE_LIMITS.pids),
	).unwrapOr(false);

/** How a running container is ended and cleaned up after: `kill` ends it at once, `killedByLauncher` says whether `kill` was called, and `configDir` is removed once it exits. */
type Ending = { kill: () => Promise<void>; killedByLauncher: () => boolean; configDir: string };

/**
 * Watches a running container's limits: every `workspaceSampleMs` it reads the cgroup's memory and pids events and measures the workspace, and kills the container past a limit.
 * `checkLimits` reads the events at once; `infrastructure` resolves once the container exited, with the limit it hit, or a SIGKILL nobody sent, which is likely the memory limit.
 */
export const watchLimits = (proc: PodmanProcess, cgroupPath: string, workspace: string, started: Started, ending: Ending) => {
	const { kill } = ending;
	let limit: InfrastructureResult | null = null;
	let sampling: Promise<void> | null = null;

	const checkLimits = async (): Promise<InfrastructureResult | null> => {
		for (const [file, event, resource] of [
			["memory.events", "oom_kill", "memory"],
			["pids.events", "max", "pids"],
		] as const) {
			const events = Result.try(() => readFileSync(join(cgroupPath, file), "utf8")).unwrapOr("");

			if (new RegExp(`${event} [1-9][0-9]*`).test(events)) limit = { kind: "ResourceLimit", resource };
		}

		return limit;
	};

	const timer = setInterval(() => {
		if (sampling || proc.exitCode !== null) return;
		sampling = (async () => {
			await checkLimits();
			const usage = await podmanOutput(started.podman, started.env, ["unshare", process.execPath, resolve(import.meta.dir, "workspace-usage.ts"), workspace]);

			if (usage.isOk()) {
				const parsed: unknown = JSON.parse(usage.value);

				if (
					Value.Check(Type.Object({ bytes: Type.Number(), entries: Type.Number() }), parsed) &&
					(parsed.bytes > RESOURCE_LIMITS.workspaceSoftBytes || parsed.entries > RESOURCE_LIMITS.workspaceSoftEntries)
				)
					limit = { kind: "ResourceLimit", resource: "workspace" };
			}

			if (limit !== null) await kill();
		})()
			.catch(() => kill())
			.finally(() => {
				sampling = null;
			});
	}, RESOURCE_LIMITS.workspaceSampleMs);

	const infrastructure = proc.exited.then(async (code): Promise<InfrastructureResult | null> => {
		clearInterval(timer);
		await sampling;

		if (code === 137 && proc.signalCode === "SIGKILL" && !ending.killedByLauncher() && limit === null) limit = { kind: "ContainerExit", code, message: "killed (likely memory limit)" };

		rmSync(ending.configDir, { recursive: true, force: true });

		return limit;
	});

	return { checkLimits, infrastructure };
};
