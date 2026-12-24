import { userInfo } from "node:os";
import { type Environment, must, run } from "./process.ts";
import type { McSet } from "./settings.ts";

/** The boot units a set can have (tools/src/boot-units.ts). */
export type UnitKind = "server" | "client" | "replay" | "tunnel";

const KINDS: ReadonlyArray<UnitKind> = ["server", "client", "replay", "tunnel"];

/** The environment for the user manager's systemctl, whatever XDG_RUNTIME_DIR the caller has. */
const userManager = (set: McSet): Environment => ({ ...set.env, XDG_RUNTIME_DIR: `/run/user/${userInfo().uid}` });

/** The set's unit `lamo-KIND@SET`, when install-units enabled it on this host, which may have no systemd. */
export const enabledUnit = async (set: McSet, kind: UnitKind): Promise<string | undefined> => {
	const unit = `lamo-${kind}@${set.name}.service`;

	if (Bun.which("systemctl", { PATH: set.env["PATH"] ?? "" }) === null) return undefined;

	const enabled = await run(["systemctl", "--user", "is-enabled", "--quiet", unit], { env: userManager(set), stdout: "ignore", stderr: "ignore" });

	return enabled.code === 0 ? unit : undefined;
};

/** Starts or stops the set's unit of `kind`; nothing where it is not enabled. */
export const manageUnit = async (set: McSet, kind: UnitKind, verb: "start" | "stop"): Promise<void> => {
	const unit = await enabledUnit(set, kind);

	if (unit !== undefined) await must(["systemctl", "--user", verb, unit], { env: userManager(set), stdout: "inherit" });
};

const MB = 1024 * 1024;

/** The memory and swap that the enabled units of `sets` use now, in MB; what runs outside them is not counted. */
export const unitMemory = async (sets: ReadonlyArray<McSet>): Promise<{ readonly ramMb: number; readonly swapMb: number }> => {
	const total = { MemoryCurrent: 0, MemorySwapCurrent: 0 };

	for (const set of sets) {
		for (const kind of KINDS) {
			const unit = await enabledUnit(set, kind);

			if (unit === undefined) continue;

			const shown = await run(["systemctl", "--user", "show", unit, "-p", "MemoryCurrent,MemorySwapCurrent"], { env: userManager(set), stdout: "pipe" });

			for (const [, key, bytes] of shown.stdout.matchAll(/^(MemoryCurrent|MemorySwapCurrent)=(\d+)$/gm)) total[key === "MemoryCurrent" ? key : "MemorySwapCurrent"] += Number(bytes);
		}
	}

	return { ramMb: Math.round(total.MemoryCurrent / MB), swapMb: Math.round(total.MemorySwapCurrent / MB) };
};
