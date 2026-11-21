import { Type } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { Result } from "better-result";
import { bootId, controlSessionId, type ControlSessionId } from "./ids.ts";
import { PortError, type ControlLoss, type ControlSession, type PortResult } from "./port.ts";
import type { Clock } from "./clock.ts";
import { Acquired, ControlRefusal, Renewed, Stamp, type ControlRequest } from "./control-wire.ts";

export const CONTROL_LEASE_MS = 1000;

const RENEW_MS = 300;

/** `lateMs` is how long after its due time the renewal timer fired, so a stalled thread shows apart from a slow request (`latencyMs`). */
export type RenewalEvent =
	| { phase: "sent"; session: ControlSessionId; at: number; expiresAt: number; lateMs: number }
	| { phase: "answered"; session: ControlSessionId; at: number; latencyMs: number; status: number | null; rotated: boolean; error: string | null };

/** What a lease tells the control session that owns it: its loss, once; each renewal, for the log; and each mod clock sample, as the offset of the mod's clock from the local one. */
export type LeaseEvents = { lost(loss: ControlLoss): void; renewal(event: RenewalEvent): void; sampled(offset: number): void };

export type Acquisition = { session: ControlSession; offset: number };

/** The one owner of the native session's lease: it takes the session, renews it until it is lost or stopped, and never takes it again by itself. */
export interface Lease {
	/** Replaces any session this lease held with a new one. */
	acquire(): PortResult<Acquisition>;
	/** Stops renewing; resolves once no renewal is sent any more. It does not release the session. */
	stop(): Promise<void>;
}

export type LeaseFactory = (events: LeaseEvents) => Lease;

/** The lease logic on the thread that runs it. The lease id never leaves it. */
export class LeaseKeeper implements Lease {
	private current: { session: ControlSession; lease: string; expiresAt: number } | null = null;
	private epoch = 0;

	constructor(
		private readonly request: ControlRequest,
		private readonly clock: Clock,
		private readonly events: LeaseEvents,
		private readonly leaseMs: number = CONTROL_LEASE_MS,
	) {}

	private error<T>(message: string): Result<T, PortError> {
		return Result.err(new PortError({ message: `control session: ${message}` }));
	}

	async acquire(): PortResult<Acquisition> {
		const epoch = ++this.epoch;
		const started = this.clock.now();
		const response = await this.request("/control/acquire", { leaseMs: this.leaseMs });

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

		if (raw.isErr() || !Value.Check(Acquired, raw.value)) return this.error("acquire refused or unreadable");

		if (epoch !== this.epoch) return this.error("lease stopped while acquiring");
		const body = raw.value;
		const session = { id: controlSessionId(body.session), generation: body.generation, boot: bootId(body.boot) };
		this.current = { session, lease: body.lease.id, expiresAt: started + body.lease.expiresAtMs - body.nowMs };
		this.schedule(epoch);

		return Result.ok({ session, offset: body.nowMs - started });
	}

	async stop(): Promise<void> {
		this.epoch++;
		this.current = null;
	}

	private schedule(epoch: number): void {
		const current = this.current;

		if (current === null) return;
		const delay = Math.max(0, Math.min(RENEW_MS, current.expiresAt - this.clock.now()));
		const due = this.clock.now() + delay;
		void this.clock.sleep(delay).then(() => this.renew(epoch, due));
	}

	private lose(reason: string): void {
		const current = this.current;
		this.current = null;

		if (current !== null) this.events.lost({ session: current.session.id, at: this.clock.now(), expiresAt: current.expiresAt, reason });
	}

	private async renew(epoch: number, due: number): Promise<void> {
		const current = this.current;

		if (epoch !== this.epoch || current === null) return;

		if (this.clock.now() >= current.expiresAt) {
			this.lose("renewal timer passed lease expiry");

			return;
		}

		const started = this.clock.now();
		this.events.renewal({ phase: "sent", session: current.session.id, at: started, expiresAt: current.expiresAt, lateMs: started - due });

		let status: number | null = null;

		const renewal = this.request("/control/renew", { session: current.session.id, leaseId: current.lease, leaseMs: this.leaseMs }).then(async (response) => {
			status = response.isOk() ? response.value.status : null;

			return response.isErr() ? Result.err(response.error) : Result.tryPromise({ try: () => response.value.json(), catch: () => new PortError({ message: "renewal unreadable" }) });
		});

		const raw = await Promise.race([renewal, this.clock.sleep(current.expiresAt - this.clock.now()).then(() => this.error<unknown>("renewal lease elapsed"))]);

		if (epoch !== this.epoch) return;
		const renewed = raw.isOk() && Value.Check(Renewed, raw.value);
		const refused = raw.isOk() && Value.Check(ControlRefusal, raw.value);
		this.events.renewal({
			phase: "answered",
			session: current.session.id,
			at: this.clock.now(),
			latencyMs: this.clock.now() - started,
			status,
			rotated: renewed && raw.value.lease.id !== current.lease,
			error: raw.isErr() ? raw.error.message : refused ? raw.value.reason : renewed ? null : "renewal unreadable",
		});

		if (raw.isOk()) {
			if (Value.Check(Renewed, raw.value) && raw.value.boot === current.session.boot) {
				current.lease = raw.value.lease.id;
				current.expiresAt = started + raw.value.lease.expiresAtMs - raw.value.nowMs;
				this.events.sampled(raw.value.nowMs - started);
			} else if (Value.Check(ControlRefusal, raw.value) || (Value.Check(Type.Object(Stamp), raw.value) && raw.value.boot !== current.session.boot)) {
				this.lose(Value.Check(ControlRefusal, raw.value) ? raw.value.reason : "bridge boot changed");

				return;
			}
		}

		if (this.clock.now() >= current.expiresAt) this.lose(raw.isErr() ? raw.error.message : "renewal lease elapsed");
		else this.schedule(epoch);
	}
}
