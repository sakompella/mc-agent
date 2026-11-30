import type { BootId, CommandId } from "../../src/bridge/ids.ts";
import type { BridgeInput } from "../../src/bridge/port.ts";

/** What the bridge applied, for the gates to check from outside the simulator's own logic. */
export type AppliedRecord = {
	commandId: CommandId;
	boot: BootId;
	generation: number;
	acceptedGenerationAtApply: number;
	sequence: number;
	kind: BridgeInput["kind"];
	deadline: number;
	appliedAt: number;
	appliedClock: number;
	revokesInstalled: number;
};

export type RevokeRecord = { boot: BootId; generation: number; installedAt: number };

/** A key held from a `hold` until the tick that released it. */
export type HoldInterval = { commandId: CommandId; boot: BootId; from: number; to: number | null; deadline: number; fromClock: number; toClock: number | null };

/** What a bridge logged of the commands it applied, the revokes it installed and the keys it held, and its clock now. */
export type BridgeLog = { applied: readonly AppliedRecord[]; revokes: readonly RevokeRecord[]; holds: readonly HoldInterval[]; bridgeNow: () => number };

/**
 * The gates on what the bridge applied, checked from the logs. A command was applied only if the fence it carried was the newest,
 * no revoke with a newer generation had been installed before (the log's order decides, since a tick and a revoke can share a millisecond), and its deadline had not passed. No key stays held past the hold's deadline
 * by more than a tick plus the allowed clock error.
 */
export function checkBridgeLog(sim: BridgeLog, slackMs: number): string[] {
	const problems: string[] = [];

	for (const a of sim.applied) {
		if (a.appliedAt > a.deadline) problems.push(`${a.commandId} applied after its deadline`);

		if (a.generation !== a.acceptedGenerationAtApply) problems.push(`${a.commandId} applied under an old generation`);

		if (sim.revokes.slice(0, a.revokesInstalled).some((r) => r.boot === a.boot && r.generation > a.generation)) problems.push(`${a.commandId} applied after a newer revoke`);
	}

	for (const h of sim.holds) {
		const end = h.to ?? sim.bridgeNow();

		if (end > h.deadline + slackMs) problems.push(`${h.commandId} held ${end - h.deadline} ms past its deadline`);
	}

	return problems;
}
