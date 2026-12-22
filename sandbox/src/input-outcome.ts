import type * as sdk from "../../mcsdk/src/public.ts";
import type { ActionOutcome, Rejection } from "./bridge/domain.ts";
import type { BridgeInstant, CommandId } from "./bridge/ids.ts";
import type { ActionOutcome as Outcome } from "./protocol.ts";

export const err = (error: sdk.PlumbingError): Outcome => ({ ok: false, error });

export const applied = (command: CommandId, appliedAt: number, more: Pick<sdk.Applied, "ended" | "turn"> = {}): Outcome => ({ ok: true, value: { command, appliedAt, ...more } });

export const unknown = (command: CommandId): Outcome => err({ kind: "ApplicationUnknown", phase: "application", command });

/** The input controller's refusals as the SDK's plumbing errors. */
const REJECTED: Record<Rejection, sdk.PlumbingError> = {
	"stale-fence": { kind: "StaleCommand", phase: "ownership" },
	"wrong-screen": { kind: "StaleScreen", phase: "application" },
	"screen-not-clickable": { kind: "ScreenNotClickable", phase: "application" },
	expired: { kind: "Busy", phase: "dispatch", reason: "expired" },
	unsupported: { kind: "Busy", phase: "dispatch", reason: "unsupported" },
	"bad-sequence": { kind: "Busy", phase: "dispatch" },
	"unknown-input": { kind: "BadArgument", phase: "validation", field: "input", message: "the client's mod is older than this broker and does not know the input" },
	"stale-frame": { kind: "Busy", phase: "dispatch", reason: "unready" },
	capability: { kind: "Busy", phase: "dispatch", reason: "unready" },
	"clock-uncertain": { kind: "Busy", phase: "dispatch", reason: "unready" },
};

/** What became of an input once it ended. A hold whose application was never seen is unknown, never applied. */
export const resultOf = (outcome: ActionOutcome, seen: { command: CommandId; appliedAt: BridgeInstant | null }): Outcome => {
	const ended = (how: NonNullable<sdk.Applied["ended"]>): Outcome => (seen.appliedAt === null ? unknown(seen.command) : applied(seen.command, seen.appliedAt, { ended: how }));

	switch (outcome.kind) {
		case "rejected":
			return err(REJECTED[outcome.reason]);
		case "application-unknown":
			return unknown(outcome.command ?? seen.command);
		case "cancelled":
			if (outcome.reason === "request") return ended("stopped");

			return err({ kind: "Cancelled", phase: "ownership", reason: outcome.reason === "operator-stop" ? "preempted" : "control-lost" });
		case "superseded":
			return ended("replaced");
		case "expired":
			return ended("duration");
	}
};
