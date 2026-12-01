import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { Result, TaggedError, type UnhandledException } from "better-result";
import type { Brand } from "./bridge/ids.ts";
import { IMAGE_INPUTS_LABEL } from "./image-inputs.ts";
import { isInside } from "./paths.ts";
import { type InfrastructureResult, RESOURCE_LIMITS } from "./resource-limits.ts";
import { hardenedText } from "./seccomp.ts";
import {
	BOOT_ID_FILE,
	clearRuntimeOfEarlierBoot,
	CONTAINER_ID,
	podmanOutput,
	readPodmanInfo,
	Refused,
	refusalOfEnv,
	refusalOfNamespace,
	refusalOfPodman,
	refusalOfStoreDir,
	requireSystemd,
} from "./podman-host.ts";
import { containerCgroup, limitsEnforced, watchLimits } from "./container-limits.ts";

/** An absolute, normalised path on the host that `--mount` can take: it has no comma, newline or NUL. */
export type HostPath = Brand<string, "HostPath">;

/** A directory strictly below the workspace root, with no symlink on its path. The launcher's `chown` mount option changes the owner of everything in it, so it is the only directory that may be given. */
export type Workspace = Brand<string, "Workspace">;

/** An existing unix socket, not a symlink: the broker's socket, the one host file the container gets besides the workspace, the SDK and its libraries. */
export type BrokerSocket = Brand<string, "BrokerSocket">;

/** An existing directory, not a symlink and not reached through one, that a team's players share: mounted read-write without `chown`, so podman leaves its owner alone. */
export type SharedDir = Brand<string, "SharedDir">;

/** An image reference that cannot be read as a podman option. */
export type ImageRef = Brand<string, "ImageRef">;

export class BadSpec extends TaggedError("BadSpec")<{ message: string }> {}

export const hostPath = (raw: string): Result<HostPath, BadSpec> => {
	if (!isAbsolute(raw) || /[,\n\0]/.test(raw)) return Result.err(new BadSpec({ message: `${JSON.stringify(raw)} is not an absolute path without comma, newline or NUL` }));

	// SAFETY: the path was just checked to be absolute and free of the characters `--mount` splits on, and `resolve` normalises it.
	return Result.ok(resolve(raw) as HostPath);
};

/** The workspace `raw` under `root`: both absolute, the workspace an existing directory below the root (not the root), and neither reached through a symlink. */
export const workspaceUnder = (root: string, raw: string): Result<Workspace, BadSpec> =>
	hostPath(root).andThen((rootPath) =>
		hostPath(raw).andThen((workspace) => {
			const refuse = (why: string): Result<Workspace, BadSpec> => Result.err(new BadSpec({ message: `workspace ${workspace} ${why} (workspace root ${rootPath})` }));

			if (workspace === rootPath || !isInside(rootPath, workspace)) return refuse("is not below the workspace root");
			const real = Result.try(() => ({ root: realpathSync(rootPath), workspace: realpathSync(workspace), directory: statSync(workspace).isDirectory() }));

			if (real.isErr() || !real.value.directory) return refuse("is not an existing directory");

			if (real.value.root !== rootPath || real.value.workspace !== workspace) return refuse("is reached through a symlink");

			// SAFETY: the path is below the root, is an existing directory, and equals its own real path, so no symlink is on it.
			return Result.ok(real.value.workspace as Workspace);
		}),
	);

export const brokerSocketAt = (raw: string): Result<BrokerSocket, BadSpec> =>
	hostPath(raw).andThen((path: string) =>
		// SAFETY: lstat found a socket at the path itself, so it is neither a symlink nor any other kind of file.
		Result.try(() => lstatSync(path).isSocket()).unwrapOr(false) ? Result.ok(path as BrokerSocket) : Result.err(new BadSpec({ message: `${path} is not a unix socket` })),
	);

export const sharedDirAt = (raw: string): Result<SharedDir, BadSpec> =>
	hostPath(raw).andThen((path: string) => {
		const real = Result.try(() => ({ directory: lstatSync(path).isDirectory(), real: realpathSync(path) }));

		// SAFETY: lstat found a directory at the path itself, and the path equals its own real path, so no symlink is on it.
		return real.isOk() && real.value.directory && real.value.real === path
			? Result.ok(path as SharedDir)
			: Result.err(new BadSpec({ message: `${path} is not an existing directory reached without a symlink` }));
	});

export const imageRef = (raw: string): Result<ImageRef, BadSpec> =>
	// SAFETY: the pattern admits only a non-empty reference with no whitespace that does not start with a dash.
	/^[^\s-]\S*$/.test(raw) ? Result.ok(raw as ImageRef) : Result.err(new BadSpec({ message: `${JSON.stringify(raw)} is not an image reference` }));

/**
 * What a sandbox container is given: its workspace, the SDK and the libraries it vendors (both read-only), the broker's socket, whether its stdin stays open, the image and the command to run, and a team's shared folder and the run's library snapshot where it has them. Nothing else varies.
 * The SDK and libraries directories must be readable by other users: the container user is a different uid on the host.
 */
export type SandboxSpec = {
	readonly workspace: Workspace;
	readonly sdk: HostPath;
	readonly libraries: HostPath;
	readonly brokerSocket: BrokerSocket;
	readonly interactive: boolean;
	readonly image: ImageRef;
	readonly command: readonly string[];
	/** The folder the players of a team share, mounted read-write at `TEAM_MOUNT`; none for a run without a team. */
	readonly shared?: SharedDir;
	/** The run's snapshot of the library (notes and programs kept from earlier runs, ADR-0050), mounted read-only at `RUN_LIBRARY_MOUNT`; none for a run without one. */
	readonly runLibrary?: HostPath;
	/** The run the container belongs to, as its `lamo.run` label: what `removeRunContainers` finds it by after the runtime died. */
	readonly run?: RunLabel;
};

/** The `lamo.run` label of a run's containers: 16 hex digits of the sha256 of its run directory. */
export type RunLabel = Brand<string, "RunLabel">;

const RUN_LABEL_KEY = "lamo.run";

/** The label of containers a test suite started, valued with the suite process's pid: what the suite's sweep finds them by. */
export const TEST_LABEL_KEY = "lamo.test";

/** The environment variable a test suite sets, in itself and so in the programs it starts, to the pid its containers are labelled with. */
export const TEST_SUITE_ENV = "LAMO_TEST_SUITE";

// SAFETY: the label is hex digits of a hash.
export const runLabel = (runDir: string): RunLabel => new Bun.CryptoHasher("sha256").update(runDir).digest("hex").slice(0, 16) as RunLabel;

/** The name the launcher gives a container, so that it can kill it: `lamo-sandbox-` and 16 hex digits. */
export type ContainerName = Brand<string, "ContainerName">;

// SAFETY: the name is the fixed prefix and hex digits of a fresh UUID.
export const newContainerName = (): ContainerName => `lamo-sandbox-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}` as ContainerName;

export const WORKSPACE_MOUNT = "/work";

/** Where a bare import of a library the SDK vendors finds it: bun looks for a bare import in `node_modules` up to the root. */
export const LIBRARIES_MOUNT = "/node_modules";

/** Where `import { mcsdk } from "mcsdk"` finds the SDK, over the empty `mcsdk` directory of the libraries. */
export const SDK_MOUNT = "/node_modules/mcsdk";

export const BROKER_SOCKET_MOUNT = "/run/broker.sock";

/** Where a team's shared folder is in each container of a run that has a team. */
export const TEAM_MOUNT = "/team";

/** Where the run's library snapshot is in each container of a run that has one. */
export const RUN_LIBRARY_MOUNT = "/library";

const CONTAINER_USER = `${CONTAINER_ID}:${CONTAINER_ID}`;

const FIXED_FLAGS: readonly string[] = [
	"--rm",
	"--memory",
	String(RESOURCE_LIMITS.memoryBytes),
	"--memory-swap",
	String(RESOURCE_LIMITS.memoryBytes),
	"--pids-limit",
	String(RESOURCE_LIMITS.pids),
	"--cpus",
	String(RESOURCE_LIMITS.cpus),
	"--ulimit",
	`fsize=${RESOURCE_LIMITS.fileBytes}:${RESOURCE_LIMITS.fileBytes}`,
	"--ulimit",
	`nofile=${RESOURCE_LIMITS.openFiles}:${RESOURCE_LIMITS.openFiles}`,
	"--network",
	"none",
	"--cap-drop",
	"all",
	"--security-opt",
	"no-new-privileges",
	"--read-only",
	"--user",
	CONTAINER_USER,
	"--userns",
	"host",
	"--pid",
	"private",
	"--ipc",
	"private",
	"--uts",
	"private",
	"--cgroupns",
	"private",
	"--http-proxy=false",
	"--pull=never",
	"--no-hosts",
	"--passwd=false",
	"--no-healthcheck",
	"--systemd=false",
	"--log-driver=none",
];

/** The files of the directory the launcher writes for one run. Podman reads its configuration from here and nowhere else the caller controls. */
const CONFIG_FILES = { containers: "containers.conf", storage: "storage.conf", registries: "registries.conf", mounts: "mounts.conf", seccomp: "seccomp.json", hooks: "hooks.d" } as const;

/**
 * The whole podman command line. Every flag but the host paths (the workspace, the SDK, its libraries, the broker's socket, and a team's shared folder and the run's library snapshot where it has them), the config directory, the container's name, its run label and `--interactive` is a constant; the command comes after the image so it cannot be read as an option.
 * The namespaces and the proxy are set on the command line, which beats PODMAN_USERNS and the caller's proxy variables.
 * In rootless podman `--userns host` is the user's own user namespace: container root is the host user and every other uid is a subordinate one, which is why the process runs as 1000.
 * `--default-mounts-file` names the launcher's empty mounts.conf, so no system or user mounts.conf adds a mount; containers.conf cannot set it.
 * Podman warnings stay visible, including cgroup-manager fallback.
 */
export const podmanArgs = (spec: SandboxSpec, configDir: HostPath, name: ContainerName): string[] => [
	"--default-mounts-file",
	join(configDir, CONFIG_FILES.mounts),
	"--log-level=warn",
	"--cgroup-manager=systemd",
	"run",
	...FIXED_FLAGS,
	"--name",
	name,
	"--security-opt",
	`seccomp=${join(configDir, CONFIG_FILES.seccomp)}`,
	"--mount",
	`type=bind,source=${spec.workspace},target=${WORKSPACE_MOUNT},rw,chown`,
	"--mount",
	`type=bind,source=${spec.libraries},target=${LIBRARIES_MOUNT},ro`,
	"--mount",
	`type=bind,source=${spec.sdk},target=${SDK_MOUNT},ro`,
	"--mount",
	`type=bind,source=${spec.brokerSocket},target=${BROKER_SOCKET_MOUNT}`,
	...(spec.shared === undefined ? [] : ["--mount", `type=bind,source=${spec.shared},target=${TEAM_MOUNT},rw`]),
	...(spec.runLibrary === undefined ? [] : ["--mount", `type=bind,source=${spec.runLibrary},target=${RUN_LIBRARY_MOUNT},ro`]),
	...(spec.interactive ? ["--interactive"] : []),
	...(spec.run === undefined ? [] : ["--label", `${RUN_LABEL_KEY}=${spec.run}`]),
	spec.image,
	...spec.command,
];

/**
 * The launcher's own podman state, beside its code, so no variable of the caller's picks it: the image store, the runtime directory (and in it the pause process whose user namespace podman joins), the runroot, the container database and volumes, and each run's config directory.
 * Nothing in it is shared with the user's other podman use; images get into its store with `loadImage`.
 */
export const LAUNCHER_STATE = resolve(import.meta.dir, "..", ".podman");

/** A directory of the launcher's own state: owned by this user, closed to everyone else, and not a symlink. */
export type StateDir = Brand<string, "StateDir">;

const STATE_LAYOUT = { store: "storage", runtime: "run", database: "libpod", volumes: "volumes" } as const;

/** Make `root` and its runtime directory with mode 0700, or refuse when `root` is there already and open to others, someone else's or a symlink. `root` is checked before anything is made in it. */
export const stateDirAt = (root: string): Result<StateDir, Refused> =>
	hostPath(root)
		.mapError((error) => new Refused({ message: error.message }))
		.andThen((path: string) => {
			const cannotMake = (error: UnhandledException) => new Refused({ message: `cannot make the launcher's state directory ${path}: ${String(error)}` });

			const made = Result.try(() => {
				mkdirSync(path, { recursive: true, mode: 0o700 });

				return lstatSync(path);
			});

			if (made.isErr()) return Result.err(cannotMake(made.error));
			const stat = made.value;

			if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
				return Result.err(new Refused({ message: `the launcher's state directory ${path} must be a directory of this user with mode 0700` }));
			const runtime = Result.try(() => mkdirSync(join(path, STATE_LAYOUT.runtime), { recursive: true, mode: 0o700 }));

			if (runtime.isErr()) return Result.err(cannotMake(runtime.error));
			const boot = Result.try(() => readFileSync(BOOT_ID_FILE, "utf8").trim());
			const cleared = boot.isOk() ? clearRuntimeOfEarlierBoot(join(path, STATE_LAYOUT.runtime), boot.value) : Result.ok(undefined);

			// SAFETY: just checked to be this user's directory, closed to group and others, and (by lstat) not a symlink.
			return cleared.isOk() ? Result.ok(path as StateDir) : Result.err(cleared.error);
		});

/** Where podman must keep its store, its config file aside: the graphroot and runroot in the launcher's state. */
const storeOf = (state: StateDir) => ({ graphRoot: join(state, STATE_LAYOUT.store), runRoot: join(state, STATE_LAYOUT.runtime, "containers") });

/** A TOML basic string: JSON's escapes are a subset of TOML's, and TOML also wants DEL escaped. */
const tomlString = (value: string): string => JSON.stringify(value).replaceAll("\x7f", "\\u007f");

/**
 * podman's whole configuration, as file name and contents. containers.conf points hooks at an empty directory (the default is a system one) and the database and volumes into the launcher's state; everything else in it is podman's built-in default.
 * The database must be the launcher's own: podman takes the graphroot and runroot recorded in its database over the ones storage.conf names.
 * storage.conf names the store and runroot in the launcher's state. registries.conf and mounts.conf are empty.
 */
export const podmanConfigFiles = (configDir: HostPath, state: StateDir) => ({
	[CONFIG_FILES.containers]: `[engine]\nhooks_dir = [${tomlString(join(configDir, CONFIG_FILES.hooks))}]\nstatic_dir = ${tomlString(join(state, STATE_LAYOUT.database))}\nvolume_path = ${tomlString(join(state, STATE_LAYOUT.volumes))}\n`,
	[CONFIG_FILES.storage]: `[storage]\ndriver = "overlay"\ngraphroot = ${tomlString(storeOf(state).graphRoot)}\nrunroot = ${tomlString(storeOf(state).runRoot)}\n`,
	[CONFIG_FILES.registries]: "",
	[CONFIG_FILES.mounts]: "",
});

/**
 * The environment podman runs with: the caller's PATH, XDG_RUNTIME_DIR in the launcher's state, and the rest pointing at the launcher's config directory.
 * Rootless podman joins the user namespace of the pause process named in XDG_RUNTIME_DIR, so the caller's runtime directory is never used.
 * CONTAINERS_CONF makes podman read that one containers.conf and skip the system, user and drop-in files (`systemConfigs` in go.podman.io/common v0.67.2).
 * CONTAINERS_STORAGE_CONF and CONTAINERS_REGISTRIES_CONF do the same for storage and registries. HOME and XDG_CONFIG_HOME at the directory leave no user file (mounts.conf, policy.json, short-name aliases) to find.
 * Nothing else of the caller's reaches podman: no PODMAN_*, CONTAINERS_CONF_OVERRIDE, CONTAINER_HOST or proxy variable.
 */
export const podmanEnv = (callerPath: string, configDir: HostPath, state: StateDir) => ({
	PATH: callerPath,
	XDG_RUNTIME_DIR: join(state, STATE_LAYOUT.runtime),
	DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${process.getuid?.()}/bus`,
	HOME: configDir,
	XDG_CONFIG_HOME: configDir,
	CONTAINERS_CONF: join(configDir, CONFIG_FILES.containers),
	CONTAINERS_STORAGE_CONF: join(configDir, CONFIG_FILES.storage),
	CONTAINERS_REGISTRIES_CONF: join(configDir, CONFIG_FILES.registries),
});

/** Write the launcher configuration and seccomp profile in a fresh private directory. The caller removes it. */
export const writeConfigDir = (state: StateDir): Result<HostPath, Refused> =>
	hardenedText()
		.mapError((error) => new Refused({ message: error.message }))
		.andThen((profile) => {
			const dir = hostPath(mkdtempSync(join(state, "config-"))).unwrap();

			const written = Result.try(() => {
				mkdirSync(join(dir, CONFIG_FILES.hooks));
				writeFileSync(join(dir, CONFIG_FILES.seccomp), profile);

				for (const [name, text] of Object.entries(podmanConfigFiles(dir, state))) writeFileSync(join(dir, name), text);
			});

			if (written.isOk()) return Result.ok(dir);
			rmSync(dir, { recursive: true, force: true });

			return Result.err(new Refused({ message: `cannot write podman's configuration in ${dir}: ${String(written.error)}` }));
		});

type PreparedPodman = { readonly podman: string; readonly configDir: HostPath; readonly env: Record<string, string> };

/** The absolute Podman binary the flake supplies. No fallback to the caller's PATH. */
export const pinnedPodman = (env: NodeJS.ProcessEnv = process.env): Result<string, Refused> => {
	const podman = env.LAMO_SANDBOX_PODMAN;

	return podman !== undefined && isAbsolute(podman) && Bun.which(podman) !== null
		? Result.ok(podman)
		: Result.err(new Refused({ message: "the pinned Podman binary is unavailable; run inside nix develop" }));
};

/** The podman binary and the config directory the launcher would use, with its state in `stateRoot`, if it would run at all. The caller removes the directory. */
const preparePodman = async (env: NodeJS.ProcessEnv, stateRoot: string): Promise<Result<PreparedPodman, Refused>> => {
	const refusal = refusalOfEnv(env);

	if (refusal !== null) return Result.err(refusal);
	const binary = pinnedPodman(env);

	if (binary.isErr()) return Result.err(binary.error);
	const podman = binary.value;
	const state = stateDirAt(stateRoot);

	if (state.isErr()) return Result.err(state.error);
	const configDir = writeConfigDir(state.value);

	if (configDir.isErr()) return Result.err(configDir.error);
	const prepared = { podman, configDir: configDir.value, env: podmanEnv(env.PATH ?? "", configDir.value, state.value) };
	const store = { configFile: join(prepared.configDir, CONFIG_FILES.storage), ...storeOf(state.value) };
	const manager = await requireSystemd(podman, prepared.env);

	if (manager.isErr()) {
		rmSync(prepared.configDir, { recursive: true, force: true });

		return Result.err(manager.error);
	}

	const info = await readPodmanInfo(podman, prepared.env);

	const hostRefusal = info.isErr()
		? info.error
		: ((await refusalOfNamespace(podman, prepared.env)) ?? refusalOfStoreDir(store.graphRoot) ?? refusalOfStoreDir(store.runRoot) ?? refusalOfPodman(info.value, store));

	if (hostRefusal === null) return Result.ok(prepared);
	rmSync(prepared.configDir, { recursive: true, force: true });

	return Result.err(hostRefusal);
};

/** Runs `use` with the podman the launcher would run, after the checks of `preparePodman`, and removes its config directory afterwards. */
const withPodman = async <T>(env: NodeJS.ProcessEnv, stateRoot: string, use: (prepared: PreparedPodman) => Promise<Result<T, Refused>>): Promise<Result<T, Refused>> => {
	const prepared = await preparePodman(env, stateRoot);

	if (prepared.isErr()) return Result.err(prepared.error);

	try {
		return await use(prepared.value);
	} finally {
		rmSync(prepared.value.configDir, { recursive: true, force: true });
	}
};

/** The podman binary the launcher would run, if it would run at all: not rootful, not remote, not named by a rootful CONTAINER_HOST, reading the launcher's configuration, using the launcher's own store, and in a user namespace where the container user is subordinate. */
export const checkPodman = (env: NodeJS.ProcessEnv, stateRoot: string = LAUNCHER_STATE): Promise<Result<string, Refused>> => withPodman(env, stateRoot, async ({ podman }) => Result.ok(podman));

/** Load the images in the tarball `podman save` wrote into the store the launcher runs images from, after the checks of `checkPodman`. The launcher never pulls, so this is how an image gets there. */
export const loadImage = (tarball: string, env: NodeJS.ProcessEnv = process.env, stateRoot: string = LAUNCHER_STATE): Promise<Result<string, Refused>> =>
	withPodman(env, stateRoot, (prepared) => podmanOutput(prepared.podman, prepared.env, ["load", "--input", tarball]));

/** An image in the launcher's store: its id, and its `lamo.image-inputs` label, null when it has none. */
export type ImageInfo = { readonly id: string; readonly inputs: string | null };

/** The id and inputs label of the image `image` names in the store the launcher runs images from, after the checks of `checkPodman`. */
export const inspectImage = (image: ImageRef, env: NodeJS.ProcessEnv = process.env, stateRoot: string = LAUNCHER_STATE): Promise<Result<ImageInfo, Refused>> =>
	withPodman(env, stateRoot, async (prepared) =>
		(await podmanOutput(prepared.podman, prepared.env, ["image", "inspect", "--format", `{{.Id}}\t{{index .Labels "${IMAGE_INPUTS_LABEL}"}}`, image])).map((out) => {
			const [id = "", inputs = ""] = out.trim().split("\t");

			return { id, inputs: inputs === "" ? null : inputs };
		}),
	);

/** Runs `command` as root of the user namespace the containers run in, through `podman unshare` with the launcher's environment, after the checks of `checkPodman`. Resolves with its stdout. */
export const unshare = (command: readonly string[], env: NodeJS.ProcessEnv = process.env, stateRoot: string = LAUNCHER_STATE): Promise<Result<string, Refused>> =>
	withPodman(env, stateRoot, (prepared) => podmanOutput(prepared.podman, prepared.env, ["unshare", ...command]));

/** Removes every container of the run labelled `run`, running or not, after the checks of `checkPodman`, and answers their names. Removing none is no error, so a second call changes nothing. */
export const removeRunContainers = (run: RunLabel, env: NodeJS.ProcessEnv = process.env, stateRoot: string = LAUNCHER_STATE): Promise<Result<string[], Refused>> =>
	withPodman(env, stateRoot, async ({ podman, env: podmanEnvironment }) => {
		const listed = await podmanOutput(podman, podmanEnvironment, ["ps", "--all", "--filter", `label=${RUN_LABEL_KEY}=${run}`, "--format", "{{.Names}}"]);

		if (listed.isErr()) return Result.err(listed.error);
		const found = listed.value.split("\n").filter((name) => name !== "");

		if (found.length === 0) return Result.ok(found);
		const removed = await podmanOutput(podman, podmanEnvironment, ["rm", "--force", "--ignore", "--time", "0", ...found]);

		return removed.map(() => found);
	});

/**
 * A running sandbox container. `proc` is its podman process: the container's stdio (stdin only when `interactive`) and its exit status. A signal sent to `proc` reaches the program, which ignores it unless it set a handler, since it is the container's first process.
 * `kill` ends the container at once, whatever its program does.
 */
export type Container<Stdio extends "inherit" | "pipe"> = {
	readonly proc: Bun.Subprocess<"pipe" | "ignore", Stdio, Stdio>;
	readonly checkLimits?: () => Promise<InfrastructureResult | null>;
	readonly infrastructure?: Promise<InfrastructureResult | null>;
	readonly kill: () => Promise<void>;
};

/**
 * The one way to start a sandbox container. It starts nothing unless the checks of `checkPodman` pass. Podman gets `podmanEnv`, not `env`.
 * The config directory, seccomp profile included, is written for this run and removed when the container exits.
 */
export const launch = async <Stdio extends "inherit" | "pipe">(
	spec: SandboxSpec,
	stdio: Stdio,
	env: NodeJS.ProcessEnv = process.env,
	stateRoot: string = LAUNCHER_STATE,
): Promise<Result<Container<Stdio>, Refused>> => {
	const prepared = await preparePodman(env, stateRoot);

	if (prepared.isErr()) return Result.err(prepared.error);
	const { podman, configDir } = prepared.value;
	const name = newContainerName();
	const gateDir = join(configDir, "gate");

	// Explicit modes: the process umask would close the gate directory to the container user, a different uid on the host.
	mkdirSync(gateDir);
	chmodSync(gateDir, 0o755);
	const gated = { ...spec, command: ["/bin/bash", "-c", 'while [ ! -e /run/launcher/ready ]; do sleep 0.01; done; exec "$@"', "sandbox-start", ...spec.command] };
	const args = podmanArgs(gated, configDir, name);
	const imageIndex = args.length - gated.command.length - 1;

	const suite = env[TEST_SUITE_ENV];

	args.splice(imageIndex, 0, "--mount", `type=bind,source=${gateDir},target=/run/launcher,ro`, ...(suite === undefined ? [] : ["--label", `${TEST_LABEL_KEY}=${suite}`]));
	const proc = Bun.spawn([podman, ...args], { env: prepared.value.env, stdin: spec.interactive ? "pipe" : "ignore", stdout: stdio, stderr: stdio });
	const started = { podman, env: prepared.value.env, name };
	let launcherKilled = false;

	const kill = async (): Promise<void> => {
		launcherKilled = true;

		if (proc.exitCode === null) await podmanOutput(podman, prepared.value.env, ["kill", "--signal", "KILL", name]);
	};

	const cgroupPath = await containerCgroup(proc, started);

	if (proc.exitCode !== null) {
		const stderr = proc.stderr instanceof ReadableStream ? await new Response(proc.stderr).text() : "see inherited stderr";

		rmSync(configDir, { recursive: true, force: true });

		return Result.err(new Refused({ message: `podman exited ${proc.exitCode}: ${stderr.trim()}` }));
	}

	if (!limitsEnforced(cgroupPath)) {
		await kill();
		await proc.exited;
		rmSync(configDir, { recursive: true, force: true });

		return Result.err(new Refused({ message: "container cgroup limits do not match required memory, process and CPU limits" }));
	}

	const released = Result.try(() => {
		writeFileSync(join(gateDir, "ready"), "");
		chmodSync(join(gateDir, "ready"), 0o644);
	});

	if (released.isErr()) {
		await kill();
		await proc.exited;
		rmSync(configDir, { recursive: true, force: true });

		return Result.err(new Refused({ message: `cannot release container start gate: ${String(released.error)}` }));
	}

	const { checkLimits, infrastructure } = watchLimits(proc, cgroupPath, spec.workspace, started, { kill, killedByLauncher: () => launcherKilled, configDir });

	return Result.ok({ proc, kill, infrastructure, checkLimits });
};
