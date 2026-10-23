import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
];

/**
 * The whole `podman run` command line. Every flag but the four host paths is a constant; the command comes after the image so it cannot be read as an option.
 * The namespaces and the proxy are set on the command line, which beats PODMAN_USERNS, containers.conf and the caller's proxy variables.
 * In rootless podman `--userns host` is the user's own user namespace: container root is the host user and every other uid is a subordinate one, which is why the process runs as 1000.
 */
export const podmanArgs = (spec: SandboxSpec, seccompProfile: HostPath): string[] => [
	"run",
	...FIXED_FLAGS,
	"--security-opt",
	`seccomp=${seccompProfile}`,
	"--mount",
	`type=bind,source=${spec.workspace},target=${WORKSPACE_MOUNT},rw,chown`,
	"--mount",
	`type=bind,source=${spec.docs},target=${DOCS_MOUNT},ro`,
	"--mount",
	`type=bind,source=${spec.brokerSocket},target=${BROKER_SOCKET_MOUNT}`,
	spec.image,
	...spec.command,
];

const PODMAN_ENV_NAMES = ["HOME", "PATH", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;

/** What rootless podman needs from its caller's environment, and nothing else: no PODMAN_*, CONTAINERS_CONF*, CONTAINER_HOST or proxy variable. */
export const podmanEnv = (env: NodeJS.ProcessEnv): Record<string, string> =>
	Object.fromEntries(PODMAN_ENV_NAMES.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])));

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
	},
	{ additionalProperties: true },
);

export type PodmanInfo = Static<typeof PodmanInfo>;

/** Refuse unless podman runs containers itself, as a user without root: not through a remote service, whichever socket or connection that is. */
export const refusalOfPodman = (info: PodmanInfo): Refused | null => {
	if (info.host.serviceIsRemote) return new Refused({ message: "podman here talks to a remote service (CONTAINER_HOST, CONTAINER_CONNECTION or a default connection); the launcher needs podman to run containers itself" });

	if (!info.host.security.rootless) return new Refused({ message: "podman here is rootful; the launcher needs rootless podman" });

	return null;
};

const readPodmanInfo = async (podman: string, env: NodeJS.ProcessEnv): Promise<Result<PodmanInfo, Refused>> => {
	const info = Bun.spawn([podman, "info", "--format", "json"], { env: podmanEnv(env), stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(info.stdout).text(), new Response(info.stderr).text(), info.exited]);
	const parsed = Result.try(() => JSON.parse(out));

	return code === 0 && parsed.isOk() && Value.Check(PodmanInfo, parsed.value) ? Result.ok(parsed.value) : Result.err(new Refused({ message: `podman info failed (exit ${code}): ${err.trim()}` }));
};

/** The podman binary the launcher would run, if it would run at all: not rootful, not remote, not named by a rootful CONTAINER_HOST. */
export const checkPodman = async (env: NodeJS.ProcessEnv): Promise<Result<string, Refused>> => {
	const refusal = refusalOfEnv(env);

	if (refusal !== null) return Result.err(refusal);
	const podman = Bun.which("podman", { PATH: env.PATH ?? "" });

	if (podman === null) return Result.err(new Refused({ message: "podman is not on PATH" }));
	const info = await readPodmanInfo(podman, env);

	if (info.isErr()) return Result.err(info.error);
	const hostRefusal = refusalOfPodman(info.value);

	return hostRefusal === null ? Result.ok(podman) : Result.err(hostRefusal);
};

/**
 * The one way to start a sandbox container. It starts nothing unless `checkPodman` passes. Podman gets `podmanEnv(env)`, not `env`.
 * The seccomp profile is generated for this run and removed when the container exits.
 */
export const launch = async (spec: SandboxSpec, stdio: "inherit" | "pipe", env: NodeJS.ProcessEnv = process.env): Promise<Result<Bun.Subprocess, Refused>> => {
	const podman = await checkPodman(env);

	if (podman.isErr()) return Result.err(podman.error);
	const profile = hardenedText();

	if (profile.isErr()) return Result.err(new Refused({ message: profile.error.message }));
	const dir = mkdtempSync(join(tmpdir(), "sandbox-seccomp-"));
	const profilePath = hostPath(join(dir, "seccomp.json")).unwrap();

	writeFileSync(profilePath, profile.value);
	const proc = Bun.spawn([podman.value, ...podmanArgs(spec, profilePath)], { env: podmanEnv(env), stdin: "ignore", stdout: stdio, stderr: stdio });

	void proc.exited.then(() => rmSync(dir, { recursive: true, force: true }));

	return Result.ok(proc);
};
