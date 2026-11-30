import { lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join, posix } from "node:path";
import { Result, TaggedError } from "better-result";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

/** The launcher will not start podman: the podman it would use could reach root, or is not there. */
export class Refused extends TaggedError("Refused")<{ message: string }> {}

/** The container user's uid and gid. The process is not container root, and its ids map to subordinate ones with no host groups. */
export const CONTAINER_ID = 1000;

/** The kernel's id of this boot. */
export const BOOT_ID_FILE = "/proc/sys/kernel/random/boot_id";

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

export const podmanOutput = async (podman: string, env: Record<string, string>, args: readonly string[]): Promise<Result<string, Refused>> => {
	const proc = Bun.spawn([podman, ...args], { env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);

	return code === 0 ? Result.ok(out) : Result.err(new Refused({ message: `podman ${args.join(" ")} failed (exit ${code}): ${err.trim()}` }));
};

export const readPodmanInfo = async (podman: string, env: Record<string, string>): Promise<Result<PodmanInfo, Refused>> =>
	(await podmanOutput(podman, env, ["info", "--format", "json"])).andThen((out) => {
		const parsed = Result.try(() => JSON.parse(out));

		return parsed.isOk() && Value.Check(PodmanInfo, parsed.value) ? Result.ok(parsed.value) : Result.err(new Refused({ message: "podman info printed something other than its JSON report" }));
	});

/** The refusal for the user namespace podman would run the container in, read through `podman unshare` with the launcher's environment, or null. */
export const refusalOfNamespace = async (podman: string, env: Record<string, string>): Promise<Refused | null> => {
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

export const requireSystemd = async (podman: string, env: Record<string, string>): Promise<Result<void, Refused>> => {
	const bus = env.DBUS_SESSION_BUS_ADDRESS?.replace(/^unix:path=/, "");

	if (!bus || !Result.try(() => statSync(bus).isSocket()).unwrapOr(false)) return Result.err(new Refused({ message: "systemd user bus is unavailable" }));
	const manager = await podmanOutput(podman, env, ["--cgroup-manager=systemd", "info", "--format", "{{.Host.CgroupManager}}"]);

	return manager.isOk() && manager.value.trim() === "systemd" ? Result.ok(undefined) : Result.err(new Refused({ message: "podman requires a working systemd user manager" }));
};
