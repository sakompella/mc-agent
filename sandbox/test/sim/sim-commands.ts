import type { BootId, CommandId } from "../../src/bridge/ids.ts";
import { bridgeInstant } from "../../src/bridge/ids.ts";
import type { AdmissionReceipt, BridgeInput, CommandStatus, SubmitRefusal } from "../../src/bridge/port.ts";

/** `screen` is the screen id of the frame the input was chosen on, as a click names it to the mod. */
export type Pending = { commandId: CommandId; generation: number; sequence: number; input: BridgeInput; deadline: number; admittedAt: number; screen: number | null };

/** The receipts and statuses the bridge keeps, as many as the mod does. */
const KEPT = 512;

/** The commands the bridge took: the queue its next tick applies, the first receipt of each command id, and the status of each. */
export class SimCommands {
	private queue: Pending[] = [];
	private readonly receipts = new Map<CommandId, AdmissionReceipt>();
	readonly statuses = new Map<CommandId, CommandStatus>();

	get queued(): number {
		return this.queue.length;
	}

	/** The first receipt of a command id the bridge saw before, marked a duplicate. */
	duplicateOf(commandId: CommandId): AdmissionReceipt | undefined {
		const known = this.receipts.get(commandId);

		return known === undefined ? undefined : { ...known, duplicate: true };
	}

	refuse(commandId: CommandId, boot: BootId, reason: SubmitRefusal, now: number): AdmissionReceipt {
		const receipt: AdmissionReceipt = { commandId, boot, duplicate: false, result: "rejected", reason };
		this.receipts.set(commandId, receipt);
		this.statuses.set(commandId, { commandId, state: reason === "expired" ? "expired" : "rejected", endedAt: bridgeInstant(now) });

		return receipt;
	}

	admit(pending: Pending, boot: BootId): AdmissionReceipt {
		const { commandId, admittedAt } = pending;
		this.queue.push(pending);
		const receipt: AdmissionReceipt = { commandId, boot, duplicate: false, result: "admitted", admittedAt: bridgeInstant(admittedAt) };
		this.receipts.set(commandId, receipt);
		this.statuses.set(commandId, { commandId, state: "queued", receivedAt: bridgeInstant(admittedAt) });

		if (this.receipts.size > KEPT) {
			for (const oldest of this.receipts.keys()) {
				if (this.receipts.size <= KEPT) break;
				this.receipts.delete(oldest);
				this.statuses.delete(oldest);
			}
		}

		return receipt;
	}

	/** Empties the queue for the tick to apply. */
	take(): Pending[] {
		return this.queue.splice(0);
	}

	/** Drops the queued commands as revoked at `at`. */
	revokeQueued(at: number): void {
		for (const p of this.queue.splice(0)) this.statuses.set(p.commandId, { ...this.statuses.get(p.commandId)!, state: "revoked", endedAt: bridgeInstant(at) });
	}

	clear(): void {
		this.queue = [];
		this.receipts.clear();
		this.statuses.clear();
	}
}
