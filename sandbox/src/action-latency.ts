import type { BridgeInstant, CommandId } from "./bridge/ids.ts";
import type { InputStatus } from "./bridge/port.ts";

/**
 * When one input went through each stage, in milliseconds since the epoch on the broker's clock: sent to the bridge, taken by it, applied at
 * a client tick, and shown first by the frame `firstFrame` (its observation name and capture time), with the client's pace at the time.
 * A stage the bridge did not report is null. The bridge's times come over through the measured offset of its clock, which may be off by up to
 * `clockUncertaintyMs` (null before the clocks were compared).
 */
export type ActionLatency = {
	bridgeSentAt: number;
	modReceivedAt: number | null;
	appliedAt: number | null;
	firstFrame: { frame: string; at: number } | null;
	fps: number | null;
	tickIntervalMs: number | null;
	clockUncertaintyMs: number | null;
};

/**
 * The latency of `command`, sent to the bridge at `sentAt` on the broker's clock, from the bridge's status `read`. `epoch` is the broker's clock's zero in
 * milliseconds since the epoch and `sync` the bridge clock's offset from the broker's (null before the clocks were compared). One `epoch` serves every stage,
 * so the stages keep the order they had on their clocks.
 */
export const actionLatency = (command: CommandId, sentAt: number, read: InputStatus | null, sync: { offsetMs: number; uncertaintyMs: number } | null, epoch: number): ActionLatency => {
	const status = read?.commands.find((c) => c.commandId === command);
	const stamp = (at: BridgeInstant | undefined) => (at === undefined || sync === null ? null : at - sync.offsetMs + epoch);
	const shown = status?.firstFrame;
	const shownAt = shown === undefined ? null : stamp(shown.at);

	return {
		bridgeSentAt: sentAt + epoch,
		modReceivedAt: stamp(status?.receivedAt),
		appliedAt: stamp(status?.appliedAt),
		firstFrame: shown === undefined || shownAt === null || read === null ? null : { frame: `${read.boot}:${shown.seq}`, at: shownAt },
		fps: read?.pace?.fps ?? null,
		tickIntervalMs: read?.pace?.tickIntervalMs ?? null,
		clockUncertaintyMs: sync?.uncertaintyMs ?? null,
	};
};
