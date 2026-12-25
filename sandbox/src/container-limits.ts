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

/** The cgroup's CPU period podman sets, in microseconds; `--cpus` sets the quota to that many periods. */
const CPU_PERIOD_US = 100_000;

/** Whether the cgroup enforces the container's memory, process and CPU limits. */
export const limitsEnforced = (cgroupPath: string): boolean =>
	Result.try(() => {
		const read = (file: string): string => readFileSync(join(cgroupPath, file), "utf8").trim();

		return (
			read("memory.max") === String(RESOURCE_LIMITS.memoryBytes) &&
			read("memory.swap.max") === "0" &&
			read("pids.max") === String(RESOURCE_LIMITS.pids) &&
			read("cpu.max") === `${RESOURCE_LIMITS.cpus * CPU_PERIOD_US} ${CPU_PERIOD_US}`
		);
	}).unwrapOr(false);

const WorkspaceUsage = Type.Object({ bytes: Type.Number(), entries: Type.Number() });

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
	/** The sampling failure last reported on stderr, until a sample succeeds: the same failure again, every second, is not reported again. */
	let reported: string | null = null;

	const report = (failure: string): void => {
		if (failure !== reported) console.error(`launcher: ${failure}`);
		reported = failure;
	};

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

	/** Reads the cgroup's events and measures the workspace, and kills the container past a limit. A measurement that fails is reported on stderr, once while it keeps failing the same way, and kills nothing. */
	const sample = async (): Promise<void> => {
		await checkLimits();

		const usage = (await podmanOutput(started.podman, started.env, ["unshare", process.execPath, resolve(import.meta.dir, "workspace-usage.ts"), workspace])).andThen((text) =>
			Result.try(() => JSON.parse(text)).andThen((parsed) => (Value.Check(WorkspaceUsage, parsed) ? Result.ok(parsed) : Result.err(new Error(`workspace-usage printed ${text.trim()}`)))),
		);

		if (usage.isErr()) report(`cannot measure the workspace of ${started.name}: ${usage.error.message}`);
		else reported = null;

		if (usage.isOk() && (usage.value.bytes > RESOURCE_LIMITS.workspaceSoftBytes || usage.value.entries > RESOURCE_LIMITS.workspaceSoftEntries))
			limit = { kind: "ResourceLimit", resource: "workspace" };

		if (limit !== null) await kill();
	};

	const timer = setInterval(() => {
		if (sampling || proc.exitCode !== null) return;
		sampling = sample()
			.catch((error) => report(`sampling the limits of ${started.name} failed: ${String(error)}`))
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
