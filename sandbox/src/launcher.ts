import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix, resolve } from "node:path";
import { Result, TaggedError } from "better-result";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { isInside } from "./paths.ts";
import { hardenedText } from "./seccomp.ts";

declare const tag: unique symbol;

type Brand<T, Name extends string> = T & { readonly [tag]: Name };

/** An absolute, normalised path on the host that `--mount` can take: it has no comma, newline or NUL. */
export type HostPath = Brand<string, "HostPath">;

/** A directory strictly below the workspace root, with no symlink on its path. The launcher's `chown` mount option changes the owner of everything in it, so it is the only directory that may be given. */
export type Workspace = Brand<string, "Workspace">;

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

export const imageRef = (raw: string): Result<ImageRef, BadSpec> =>
	// SAFETY: the pattern admits only a non-empty reference with no whitespace that does not start with a dash.
	/^[^\s-]\S*$/.test(raw) ? Result.ok(raw as ImageRef) : Result.err(new BadSpec({ message: `${JSON.stringify(raw)} is not an image reference` }));

/** What a sandbox container is given: its workspace, the SDK documentation (read-only), the broker's socket, the image and the command to run. Nothing else varies. */
export type SandboxSpec = {
	readonly workspace: Workspace;
	readonly docs: HostPath;
	readonly brokerSocket: HostPath;
	readonly image: ImageRef;
	readonly command: readonly string[];
};

export const WORKSPACE_MOUNT = "/work";

export const DOCS_MOUNT = "/docs";

export const BROKER_SOCKET_MOUNT = "/run/broker.sock";

/** The container user. The process is not container root, and its uid maps to a subordinate uid with no host groups. */
const CONTAINER_USER = "1000:1000";

const FIXED_FLAGS: readonly string[] = [
	"--rm",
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
 * The whole podman command line. Every flag but the four host paths and the config directory is a constant; the command comes after the image so it cannot be read as an option.
 * The namespaces and the proxy are set on the command line, which beats PODMAN_USERNS and the caller's proxy variables.
 * In rootless podman `--userns host` is the user's own user namespace: container root is the host user and every other uid is a subordinate one, which is why the process runs as 1000.
 * `--default-mounts-file` names the launcher's empty mounts.conf, so no system or user mounts.conf adds a mount; containers.conf cannot set it.
 */
export const podmanArgs = (spec: SandboxSpec, configDir: HostPath): string[] => [
	"--default-mounts-file",
	join(configDir, CONFIG_FILES.mounts),
	"run",
	...FIXED_FLAGS,
	"--security-opt",
	`seccomp=${join(configDir, CONFIG_FILES.seccomp)}`,
	"--mount",
	`type=bind,source=${spec.workspace},target=${WORKSPACE_MOUNT},rw,chown`,
	"--mount",
	`type=bind,source=${spec.docs},target=${DOCS_MOUNT},ro`,
	"--mount",
	`type=bind,source=${spec.brokerSocket},target=${BROKER_SOCKET_MOUNT}`,
	spec.image,
	...spec.command,
];

/** What podman needs from its caller: the PATH that finds it, and the data directory that holds the user's usual store, whose images the launcher runs. */
export type PodmanCaller = { readonly path: string; readonly dataHome: string };

export const podmanCallerOf = (env: NodeJS.ProcessEnv): Result<PodmanCaller, Refused> => {
	const dataHome = env.XDG_DATA_HOME ?? (env.HOME === undefined ? undefined : join(env.HOME, ".local", "share"));

	if (dataHome === undefined) return Result.err(new Refused({ message: "the launcher needs XDG_DATA_HOME or HOME to find podman's image store" }));

	return Result.ok({ path: env.PATH ?? "", dataHome });
};

/**
 * The launcher's own podman state, beside its code, so no variable of the caller's picks it: the runtime directory (and in it the pause process whose user namespace podman joins), the runroot, the container database and volumes, and each run's config directory.
 * Only the image store is shared with the user's other podman use.
 */
export const LAUNCHER_STATE = resolve(import.meta.dir, "..", ".podman");

/** A directory of the launcher's own state: owned by this user, closed to everyone else, and not a symlink. */
export type StateDir = Brand<string, "StateDir">;

const STATE_LAYOUT = { runtime: "run", database: "libpod", volumes: "volumes" } as const;

/** Make `root` and its runtime directory with mode 0700, or refuse when `root` is there already and open to others, someone else's or a symlink. */
export const stateDirAt = (root: string): Result<StateDir, Refused> =>
	hostPath(root)
		.mapError((error) => new Refused({ message: error.message }))
		.andThen((path: string) => {
			const made = Result.try(() => {
				mkdirSync(join(path, STATE_LAYOUT.runtime), { recursive: true, mode: 0o700 });

				return lstatSync(path);
			});

			if (made.isErr()) return Result.err(new Refused({ message: `cannot make the launcher's state directory ${path}: ${String(made.error)}` }));
			const stat = made.value;

			if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return Result.err(new Refused({ message: `the launcher's state directory ${path} must be a directory of this user with mode 0700` }));

			// SAFETY: just checked to be this user's directory, closed to group and others, and (by lstat) not a symlink.
			return Result.ok(path as StateDir);
		});

const runrootOf = (state: StateDir): string => join(state, STATE_LAYOUT.runtime, "containers");

/** A TOML basic string: JSON's escapes are a subset of TOML's, and TOML also wants DEL escaped. */
const tomlString = (value: string): string => JSON.stringify(value).replaceAll("\x7f", "\\u007f");

/**
 * podman's whole configuration, as file name and contents. containers.conf points hooks at an empty directory (the default is a system one) and the database and volumes into the launcher's state; everything else in it is podman's built-in default.
 * The database must be the launcher's own: podman takes the runroot recorded in its database over the one storage.conf names.
 * storage.conf names podman's rootless default store, so images pulled with plain podman are found, and a runroot in the launcher's state. registries.conf and mounts.conf are empty.
 */
export const podmanConfigFiles = (configDir: HostPath, caller: PodmanCaller, state: StateDir) => ({
	[CONFIG_FILES.containers]: `[engine]\nhooks_dir = [${tomlString(join(configDir, CONFIG_FILES.hooks))}]\nstatic_dir = ${tomlString(join(state, STATE_LAYOUT.database))}\nvolume_path = ${tomlString(join(state, STATE_LAYOUT.volumes))}\n`,
	[CONFIG_FILES.storage]: `[storage]\ndriver = "overlay"\ngraphroot = ${tomlString(join(caller.dataHome, "containers", "storage"))}\nrunroot = ${tomlString(runrootOf(state))}\n`,
	[CONFIG_FILES.registries]: "",
	[CONFIG_FILES.mounts]: "",
});

/**
 * The environment podman runs with: PATH from the caller, XDG_RUNTIME_DIR in the launcher's state, and the rest pointing at the launcher's config directory.
 * Rootless podman joins the user namespace of the pause process named in XDG_RUNTIME_DIR, so the caller's runtime directory is never used.
 * CONTAINERS_CONF makes podman read that one containers.conf and skip the system, user and drop-in files (`systemConfigs` in go.podman.io/common v0.67.2).
 * CONTAINERS_STORAGE_CONF and CONTAINERS_REGISTRIES_CONF do the same for storage and registries. HOME and XDG_CONFIG_HOME at the directory leave no user file (mounts.conf, policy.json, short-name aliases) to find.
 * Nothing else of the caller's reaches podman: no PODMAN_*, CONTAINERS_CONF_OVERRIDE, CONTAINER_HOST or proxy variable.
 */
export const podmanEnv = (caller: PodmanCaller, configDir: HostPath, state: StateDir) => ({
	PATH: caller.path,
	XDG_RUNTIME_DIR: join(state, STATE_LAYOUT.runtime),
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
		store: Type.Object({ configFile: Type.String(), runRoot: Type.String() }, { additionalProperties: true }),
	},
	{ additionalProperties: true },
);

export type PodmanInfo = Static<typeof PodmanInfo>;

/** Refuse unless podman runs containers itself, as a user without root, and uses the launcher's storage.conf and runroot: not through a remote service, whichever socket or connection that is. */
export const refusalOfPodman = (info: PodmanInfo, storageConf: string, runroot: string): Refused | null => {
	if (info.host.serviceIsRemote) return new Refused({ message: "podman here talks to a remote service (CONTAINER_HOST, CONTAINER_CONNECTION or a default connection); the launcher needs podman to run containers itself" });

	if (!info.host.security.rootless) return new Refused({ message: "podman here is rootful; the launcher needs rootless podman" });

	if (info.store.configFile !== storageConf) return new Refused({ message: `podman read its storage configuration from ${info.store.configFile}, not the launcher's ${storageConf}` });

	if (info.store.runRoot !== runroot) return new Refused({ message: `podman uses the runroot ${info.store.runRoot}, not the launcher's ${runroot}` });

	return null;
};

const readPodmanInfo = async (podman: string, env: Record<string, string>): Promise<Result<PodmanInfo, Refused>> => {
	const info = Bun.spawn([podman, "info", "--format", "json"], { env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(info.stdout).text(), new Response(info.stderr).text(), info.exited]);
	const parsed = Result.try(() => JSON.parse(out));

	return code === 0 && parsed.isOk() && Value.Check(PodmanInfo, parsed.value) ? Result.ok(parsed.value) : Result.err(new Refused({ message: `podman info failed (exit ${code}): ${err.trim()}` }));
};

const writeConfigDir = (caller: PodmanCaller, state: StateDir): Result<HostPath, Refused> =>
	hardenedText()
		.mapError((error) => new Refused({ message: error.message }))
		.andThen((profile) => {
			const dir = hostPath(mkdtempSync(join(state, "config-"))).unwrap();

			const written = Result.try(() => {
				mkdirSync(join(dir, CONFIG_FILES.hooks));
				writeFileSync(join(dir, CONFIG_FILES.seccomp), profile);

				for (const [name, text] of Object.entries(podmanConfigFiles(dir, caller, state))) writeFileSync(join(dir, name), text);
			});

			if (written.isOk()) return Result.ok(dir);
			rmSync(dir, { recursive: true, force: true });

			return Result.err(new Refused({ message: `cannot write podman's configuration in ${dir}: ${String(written.error)}` }));
		});

type PreparedPodman = { readonly podman: string; readonly configDir: HostPath; readonly env: Record<string, string> };

/** The podman binary and the config directory the launcher would use, with its state in `stateRoot`, if it would run at all. The caller removes the directory. */
const preparePodman = async (env: NodeJS.ProcessEnv, stateRoot: string): Promise<Result<PreparedPodman, Refused>> => {
	const refusal = refusalOfEnv(env);

	if (refusal !== null) return Result.err(refusal);
	const podman = Bun.which("podman", { PATH: env.PATH ?? "" });

	if (podman === null) return Result.err(new Refused({ message: "podman is not on PATH" }));
	const caller = podmanCallerOf(env);

	if (caller.isErr()) return Result.err(caller.error);
	const state = stateDirAt(stateRoot);

	if (state.isErr()) return Result.err(state.error);
	const configDir = writeConfigDir(caller.value, state.value);

	if (configDir.isErr()) return Result.err(configDir.error);
	const prepared = { podman, configDir: configDir.value, env: podmanEnv(caller.value, configDir.value, state.value) };
	const info = await readPodmanInfo(podman, prepared.env);
	const hostRefusal = info.isErr() ? info.error : refusalOfPodman(info.value, join(prepared.configDir, CONFIG_FILES.storage), runrootOf(state.value));

	if (hostRefusal === null) return Result.ok(prepared);
	rmSync(prepared.configDir, { recursive: true, force: true });

	return Result.err(hostRefusal);
};

/** The podman binary the launcher would run, if it would run at all: not rootful, not remote, not named by a rootful CONTAINER_HOST, and reading the launcher's configuration. */
export const checkPodman = async (env: NodeJS.ProcessEnv, stateRoot: string = LAUNCHER_STATE): Promise<Result<string, Refused>> => {
	const prepared = await preparePodman(env, stateRoot);

	if (prepared.isOk()) rmSync(prepared.value.configDir, { recursive: true, force: true });

	return prepared.map(({ podman }) => podman);
};

/**
 * The one way to start a sandbox container. It starts nothing unless the checks of `checkPodman` pass. Podman gets `podmanEnv`, not `env`.
 * The config directory, seccomp profile included, is written for this run and removed when the container exits.
 */
export const launch = async (spec: SandboxSpec, stdio: "inherit" | "pipe", env: NodeJS.ProcessEnv = process.env, stateRoot: string = LAUNCHER_STATE): Promise<Result<Bun.Subprocess, Refused>> => {
	const prepared = await preparePodman(env, stateRoot);

	if (prepared.isErr()) return Result.err(prepared.error);
	const { podman, configDir } = prepared.value;
	const proc = Bun.spawn([podman, ...podmanArgs(spec, configDir)], { env: prepared.value.env, stdin: "ignore", stdout: stdio, stderr: stdio });

	void proc.exited.then(() => rmSync(configDir, { recursive: true, force: true }));

	return Result.ok(proc);
};
