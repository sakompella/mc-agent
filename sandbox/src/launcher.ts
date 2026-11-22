import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join, posix, resolve } from "node:path";
import { Result, TaggedError, type UnhandledException } from "better-result";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { Brand } from "./bridge/ids.ts";
import { IMAGE_INPUTS_LABEL } from "./image-inputs.ts";
import { isInside } from "./paths.ts";
import { RESOURCE_LIMITS, type InfrastructureResult } from "./resource-limits.ts";
import { hardenedText } from "./seccomp.ts";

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

/** The launcher will not start podman: the podman it would use could reach root, or is not there. */
export class Refused extends TaggedError("Refused")<{ message: string }> {}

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

/** The container user's uid and gid. The process is not container root, and its ids map to subordinate ones with no host groups. */
const CONTAINER_ID = 1000;

const CONTAINER_USER = `${CONTAINER_ID}:${CONTAINER_ID}`;

const FIXED_FLAGS: readonly string[] = [
	"--rm",
	"--memory",
	String(RESOURCE_LIMITS.memoryBytes),
	"--memory-swap",
	String(RESOURCE_LIMITS.memoryBytes),
	"--pids-limit",
	String(RESOURCE_LIMITS.pids),
	"--ulimit",
	`fsize=${RESOURCE_LIMITS.fileBytes}:${RESOURCE_LIMITS.fileBytes}`,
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

/** The kernel's id of this boot. */
const BOOT_ID_FILE = "/proc/sys/kernel/random/boot_id";

/**
 * Podman keeps the boot id it ran under in `libpod/tmp/alive` of its runtime directory and refuses to start under another ("an unhandled reboot has occurred"). It expects that directory on a tmpfs, which a reboot empties,
 * but the launcher's lives beside its code. When the recorded id is not `bootId`, clears the two directories podman names (its runroot, `containers`, and `libpod/tmp`); the images and containers' database are elsewhere in the state and stay.
 * Nothing of the earlier boot can still run, so nothing live is removed. A runtime directory with no record is left to podman.
 */
export const clearRuntimeOfEarlierBoot = (runtime: string, bootId: string): Result<void, Refused> => {
	const recorded = Result.try(() => readFileSync(join(runtime, "libpod", "tmp", "alive"), "utf8").trim());

	if (recorded.isErr() || recorded.value === bootId) return Result.ok(undefined);

	return Result.try(() => {
		rmSync(join(runtime, "containers"), { recursive: true, force: true });
		rmSync(join(runtime, "libpod", "tmp"), { recursive: true, force: true });
	}).mapError((error) => new Refused({ message: `cannot clear podman's runtime state of an earlier boot in ${runtime}: ${String(error)}` }));
};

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

/** The rootful podman service socket. A process that can use it is root. */
export const ROOTFUL_SOCKET = "/run/podman/podman.sock";

const socketPathOf = (containerHost: string): string => {
	const path = posix.normalize(containerHost.replace(/^unix:(\/\/)?/, ""));

	return path.replace(/^\/var\/run\//, "/run/");
};

/** Refuse when CONTAINER_HOST names the rootful socket, in any spelling of its path. Other values are left to `refusalOfPodman`, which asks podman where it would go. */
export const refusalOfEnv = (env: NodeJS.ProcessEnv): Refused | null =>
	env.CONTAINER_HOST !== undefined && socketPathOf(env.CONTAINER_HOST) === ROOTFUL_SOCKET
		? new Refused({ message: `CONTAINER_HOST points at the rootful podman socket (${ROOTFUL_SOCKET}); unset it` })
		: null;

const PodmanInfo = Type.Object(
	{
		host: Type.Object({ security: Type.Object({ rootless: Type.Boolean() }, { additionalProperties: true }), serviceIsRemote: Type.Boolean() }, { additionalProperties: true }),
		store: Type.Object({ configFile: Type.String(), graphRoot: Type.String(), runRoot: Type.String() }, { additionalProperties: true }),
	},
	{ additionalProperties: true },
);

export type PodmanInfo = Static<typeof PodmanInfo>;

/** The storage podman must use: the launcher's storage.conf, and the graphroot and runroot it names. */
export type LauncherStore = Pick<PodmanInfo["store"], "configFile" | "graphRoot" | "runRoot">;

/**
 * Refuse unless podman runs containers itself, as a user without root, and uses the launcher's storage.conf, graphroot and runroot: not through a remote service, whichever socket or connection that is.
 * Podman takes the graphroot and runroot its database recorded first over the ones storage.conf names, so a database made with another store shows here.
 */
export const refusalOfPodman = (info: PodmanInfo, store: LauncherStore): Refused | null => {
	if (info.host.serviceIsRemote)
		return new Refused({ message: "podman here talks to a remote service (CONTAINER_HOST, CONTAINER_CONNECTION or a default connection); the launcher needs podman to run containers itself" });

	if (!info.host.security.rootless) return new Refused({ message: "podman here is rootful; the launcher needs rootless podman" });

	if (info.store.configFile !== store.configFile) return new Refused({ message: `podman read its storage configuration from ${info.store.configFile}, not the launcher's ${store.configFile}` });

	for (const [name, key] of [
		["graphroot", "graphRoot"],
		["runroot", "runRoot"],
	] as const) {
		if (info.store[key] !== store[key])
			return new Refused({ message: `podman uses the ${name} ${info.store[key]}, not the launcher's ${store[key]}, as its database recorded it; start a new launcher state (sandbox/README.md)` });
	}

	return null;
};

/** Refuse unless `path`, a directory of podman's store, is this user's, not a symlink, and not writable by group or others. */
export const refusalOfStoreDir = (path: string): Refused | null => {
	const stat = Result.try(() => lstatSync(path));

	return stat.isOk() && stat.value.isDirectory() && stat.value.uid === process.getuid?.() && (stat.value.mode & 0o022) === 0
		? null
		: new Refused({ message: `podman's store directory ${path} must be a directory of this user, not a symlink, that group and others cannot write` });
};

/** The host user, as /etc/subuid and /etc/subgid name it, and the ids its own files and processes have. Read from the password database, not the environment. */
export type HostUser = { readonly name: string; readonly uid: number; readonly gid: number };

/** The host user from the password database through `id`, which follows NSS. Bun's `userInfo().username` reads `USER` and says "unknown" without it. */
export const hostUser = (): Result<HostUser, Refused> => {
	const { uid, gid } = userInfo();
	const id = Bun.spawnSync(["id", "-un", String(uid)], { env: { PATH: process.env.PATH ?? "/run/current-system/sw/bin:/usr/bin:/bin" } });
	const name = id.stdout.toString().trim();

	return id.exitCode === 0 && name !== "" ? Result.ok({ name, uid, gid }) : Result.err(new Refused({ message: `the password database has no name for uid ${uid}` }));
};

/**
 * Refuse unless container id 1000 maps, under `map` (the text of a /proc/PID/uid_map or gid_map), into one of the host user's ranges in `subordinate` (the text of /etc/subuid or /etc/subgid) and not onto the user's own uid or gid.
 * Podman runs the container in the user namespace of its pause process; a planted one can map the container user onto the host user.
 */
export const refusalOfMapping = (kind: "uid" | "gid", map: string, subordinate: string, user: HostUser): Refused | null => {
	const rows = (text: string, separator: RegExp) =>
		text
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map((line) => line.trim().split(separator));

	const hostId = rows(map, /\s+/)
		.map((fields) => fields.map(Number))
		.flatMap(([inside = Number.NaN, outside = Number.NaN, count = 0]) => (inside <= CONTAINER_ID && CONTAINER_ID < inside + count ? [outside + CONTAINER_ID - inside] : []))
		.at(0);

	const granted = rows(subordinate, /:/).some(
		([owner, first, count]) => (owner === user.name || owner === String(user.uid)) && hostId !== undefined && Number(first) <= hostId && hostId < Number(first) + Number(count),
	);

	if (hostId === undefined || Number.isNaN(hostId)) return new Refused({ message: `podman's user namespace does not map container ${kind} ${CONTAINER_ID}` });

	if (hostId === (kind === "uid" ? user.uid : user.gid))
		return new Refused({ message: `container ${kind} ${CONTAINER_ID} maps to host ${kind} ${hostId}, the host user's own; podman joined a user namespace it did not make` });

	return granted ? null : new Refused({ message: `container ${kind} ${CONTAINER_ID} maps to host ${kind} ${hostId}, which /etc/sub${kind} does not give ${user.name}` });
};

const podmanOutput = async (podman: string, env: Record<string, string>, args: readonly string[]): Promise<Result<string, Refused>> => {
	const proc = Bun.spawn([podman, ...args], { env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);

	return code === 0 ? Result.ok(out) : Result.err(new Refused({ message: `podman ${args.join(" ")} failed (exit ${code}): ${err.trim()}` }));
};

const readPodmanInfo = async (podman: string, env: Record<string, string>): Promise<Result<PodmanInfo, Refused>> =>
	(await podmanOutput(podman, env, ["info", "--format", "json"])).andThen((out) => {
		const parsed = Result.try(() => JSON.parse(out));

		return parsed.isOk() && Value.Check(PodmanInfo, parsed.value) ? Result.ok(parsed.value) : Result.err(new Refused({ message: "podman info printed something other than its JSON report" }));
	});

/** The refusal for the user namespace podman would run the container in, read through `podman unshare` with the launcher's environment, or null. */
const refusalOfNamespace = async (podman: string, env: Record<string, string>): Promise<Refused | null> => {
	const user = hostUser();

	if (user.isErr()) return user.error;

	for (const kind of ["uid", "gid"] as const) {
		const map = await podmanOutput(podman, env, ["unshare", "cat", `/proc/self/${kind}_map`]);
		const subordinate = Result.try(() => readFileSync(`/etc/sub${kind}`, "utf8")).unwrapOr("");
		const refusal = map.isErr() ? map.error : refusalOfMapping(kind, map.value, subordinate, user.value);

		if (refusal !== null) return refusal;
	}

	return null;
};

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

export const requireSystemd = async (podman: string, env: Record<string, string>): Promise<Result<void, Refused>> => {
	const bus = env.DBUS_SESSION_BUS_ADDRESS?.replace(/^unix:path=/, "");

	if (!bus || !Result.try(() => statSync(bus).isSocket()).unwrapOr(false)) return Result.err(new Refused({ message: "systemd user bus is unavailable" }));
	const manager = await podmanOutput(podman, env, ["--cgroup-manager=systemd", "info", "--format", "{{.Host.CgroupManager}}"]);

	return manager.isOk() && manager.value.trim() === "systemd" ? Result.ok(undefined) : Result.err(new Refused({ message: "podman requires a working systemd user manager" }));
};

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

	let limit: InfrastructureResult | null = null;
	let launcherKilled = false;

	const kill = async (): Promise<void> => {
		launcherKilled = true;

		if (proc.exitCode === null) await podmanOutput(podman, prepared.value.env, ["kill", "--signal", "KILL", name]);
	};

	let cgroupPath = "";
	const deadline = Date.now() + 10_000;

	while (proc.exitCode === null && Date.now() < deadline) {
		const inspected = await podmanOutput(podman, prepared.value.env, ["inspect", "--format", "{{.State.CgroupPath}}", name]);

		if (inspected.isOk() && inspected.value.trim().startsWith("/")) {
			cgroupPath = join("/sys/fs/cgroup", inspected.value.trim());

			if (Result.try(() => statSync(join(cgroupPath, "memory.max")).isFile()).unwrapOr(false)) break;
		}

		await Bun.sleep(10);
	}

	if (proc.exitCode !== null) {
		const stderr = proc.stderr instanceof ReadableStream ? await new Response(proc.stderr).text() : "see inherited stderr";

		rmSync(configDir, { recursive: true, force: true });

		return Result.err(new Refused({ message: `podman exited ${proc.exitCode}: ${stderr.trim()}` }));
	}

	const enforced = Result.try(
		() =>
			readFileSync(join(cgroupPath, "memory.max"), "utf8").trim() === String(RESOURCE_LIMITS.memoryBytes) && readFileSync(join(cgroupPath, "pids.max"), "utf8").trim() === String(RESOURCE_LIMITS.pids),
	).unwrapOr(false);

	if (!enforced) {
		await kill();
		await proc.exited;
		rmSync(configDir, { recursive: true, force: true });

		return Result.err(new Refused({ message: "container cgroup limits do not match required memory and process limits" }));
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
			const usage = await podmanOutput(podman, prepared.value.env, ["unshare", process.execPath, resolve(import.meta.dir, "workspace-usage.ts"), spec.workspace]);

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

		if (code === 137 && proc.signalCode === "SIGKILL" && !launcherKilled && limit === null) limit = { kind: "ContainerExit", code, message: "killed (likely memory limit)" };

		rmSync(configDir, { recursive: true, force: true });

		return limit;
	});

	return Result.ok({ proc, kill, infrastructure, checkLimits });
};
