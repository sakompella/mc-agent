import { Type } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { Result } from "better-result";
import { bootId, bridgeInstant, commandId, controlSessionId, type ControlSessionId } from "./ids.ts";
import {
	PortError,
	type AdmissionReceipt,
	type ControlSession,
	type InputStatus,
	type CommandStatus,
	type PortResult,
	type StopReceipt,
	type SubmitCommand,
	type SubmitRefusal,
	type ControlLoss,
} from "./port.ts";
import { systemClock, type Clock } from "./clock.ts";
import type { BridgeKey } from "./port.ts";
import type { InputBody } from "./bridge-port.ts";

const Lease = Type.Object({ id: Type.String(), expiresAtMs: Type.Number() });

const Stamp = { boot: Type.String(), nowMs: Type.Number() };

const Acquired = Type.Object({ ...Stamp, session: Type.String(), generation: Type.Integer(), lease: Lease });

const Renewed = Type.Object({ ...Stamp, generation: Type.Integer(), lease: Lease });

const Stopped = Type.Object({ ...Stamp, generation: Type.Integer(), fencedAtMs: Type.Number() });

const Reasons = Type.Union(
	["no-session", "foreign-session", "lease-expired", "stale-generation", "bad-sequence", "expired", "queue-full", "bad-request", "stale-screen", "screen-not-clickable"].map((s) => Type.Literal(s)),
);

const ControlRefusal = Type.Object({ ...Stamp, result: Type.Literal("rejected"), reason: Reasons });

const Receipt = Type.Object({
	...Stamp,
	commandId: Type.String(),
	duplicate: Type.Boolean(),
	result: Type.Union([Type.Literal("admitted"), Type.Literal("rejected")]),
	reason: Type.Optional(Reasons),
});

const HoldKey = Type.Union(["forward", "back", "left", "right", "jump", "sneak", "sprint", "attack", "use"].map((s) => Type.Literal(s)));

const Status = Type.Object({
	...Stamp,
	session: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	generation: Type.Integer(),
	lease: Type.Optional(Type.Union([Lease, Type.Null()])),
	commands: Type.Array(
		Type.Object({
			receipt: Receipt,
			state: Type.Union(["queued", "applied", "expired", "revoked", "rejected"].map((s) => Type.Literal(s))),
			reason: Type.Optional(Reasons),
			appliedAtMs: Type.Optional(Type.Number()),
			endedAtMs: Type.Optional(Type.Number()),
			turn: Type.Optional(Type.Object({ yawDeg: Type.Number(), pitchDeg: Type.Number() })),
			moved: Type.Optional(Type.Object({ dx: Type.Number(), dy: Type.Number(), dz: Type.Number() })),
			firstFrame: Type.Optional(Type.Object({ id: Type.Integer(), atMs: Type.Number() })),
		}),
	),
	fps: Type.Optional(Type.Number()),
	tickIntervalMs: Type.Optional(Type.Number()),
	heldKeys: Type.Array(Type.String()),
	lastReleaseAtMs: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
});

const refusal = (reason: string | undefined): SubmitRefusal => {
	switch (reason) {
		case "expired":
		case "bad-sequence":
		case "queue-full":
		case "stale-screen":
		case "screen-not-clickable":
			return reason;
		case "no-session":
		case "foreign-session":
		case "lease-expired":
		case "stale-generation":
			return "stale-generation";
		default:
			return "unsupported";
	}
};

const CONTROL_LEASE_MS = 1000;

const RENEW_MS = 300;

export type RenewalEvent =
	| { phase: "sent"; session: ControlSessionId; at: number; expiresAt: number }
	| { phase: "answered"; session: ControlSessionId; at: number; latencyMs: number; status: number | null; rotated: boolean; error: string | null };

type ControlBody =
	| { leaseMs: number }
	| { session: ControlSessionId; leaseId: string; leaseMs: number }
	| { session: ControlSessionId }
	| { session: ControlSessionId; generation: number; sequence: number; commandId: string; deadlineMs: number; input: InputBody };

type Request = (path: string, body?: ControlBody) => PortResult<Response>;

export class ModControl {
	private current: { session: ControlSession; lease: string; expiresAt: number; sender: Promise<void> } | null = null;
	private offset = 0;
	private epoch = 0;

	constructor(
		private readonly request: Request,
		private readonly setBoot: (boot: string) => void,
		private readonly clock: Clock = systemClock,
		private readonly onLost: (session: ControlSessionId, loss: ControlLoss) => void = () => undefined,
		private readonly onRenewal: (event: RenewalEvent) => void = () => undefined,
	) {}

	async time(): PortResult<ReturnType<typeof bridgeInstant>> {
		const started = this.clock.now();
		const response = await this.request("/control/status");

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

		if (raw.isErr() || !Value.Check(Type.Object(Stamp), raw.value)) return this.error("clock unreadable");
		this.setBoot(raw.value.boot);
		this.offset = raw.value.nowMs - started;

		return Result.ok(bridgeInstant(raw.value.nowMs));
	}

	private error<T>(message: string): Result<T, PortError> {
		return Result.err(new PortError({ message: `control session: ${message}` }));
	}

	async acquire(): PortResult<ControlSession> {
		this.cancel();
		const epoch = this.epoch;

		const started = this.clock.now();
		const response = await this.request("/control/acquire", { leaseMs: CONTROL_LEASE_MS });

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

		if (raw.isErr() || !Value.Check(Acquired, raw.value)) return this.error("acquire refused or unreadable");
		const body = raw.value;
		const session = { id: controlSessionId(body.session), generation: body.generation, boot: bootId(body.boot) };
		this.setBoot(body.boot);
		this.offset = body.nowMs - started;
		this.current = { session, lease: body.lease.id, expiresAt: started + body.lease.expiresAtMs - body.nowMs, sender: Promise.resolve() };
		this.schedule(epoch);

		return Result.ok(session);
	}

	/** The latest mod clock sample, advanced by local time since its request was sent, so it is never behind the mod and a hold sized from it never outlasts its deadline. */
	now(): number {
		return this.clock.now() + this.offset;
	}

	private schedule(epoch: number): void {
		const current = this.current;

		if (current === null) return;
		void this.clock.sleep(Math.max(0, Math.min(RENEW_MS, current.expiresAt - this.clock.now()))).then(() => this.renew(epoch));
	}

	private lose(reason: string): void {
		const current = this.current;
		this.current = null;

		if (current !== null) this.onLost(current.session.id, { session: current.session.id, at: this.clock.now(), expiresAt: current.expiresAt, reason });
	}

	private async renew(epoch: number): Promise<void> {
		const current = this.current;

		if (epoch !== this.epoch || current === null) return;

		if (this.clock.now() >= current.expiresAt) {
			this.lose("renewal timer passed lease expiry");

			return;
		}

		const started = this.clock.now();
		this.onRenewal({ phase: "sent", session: current.session.id, at: started, expiresAt: current.expiresAt });

		let status: number | null = null;

		const renewal = this.request("/control/renew", { session: current.session.id, leaseId: current.lease, leaseMs: CONTROL_LEASE_MS }).then(async (response) => {
			status = response.isOk() ? response.value.status : null;

			return response.isErr() ? Result.err(response.error) : Result.tryPromise({ try: () => response.value.json(), catch: () => new PortError({ message: "renewal unreadable" }) });
		});

		const raw = await Promise.race([renewal, this.clock.sleep(current.expiresAt - this.clock.now()).then(() => this.error<unknown>("renewal lease elapsed"))]);

		if (epoch !== this.epoch) return;
		const renewed = raw.isOk() && Value.Check(Renewed, raw.value);
		const refused = raw.isOk() && Value.Check(ControlRefusal, raw.value);
		this.onRenewal({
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
				this.offset = raw.value.nowMs - started;
			} else if (Value.Check(ControlRefusal, raw.value) || (Value.Check(Type.Object(Stamp), raw.value) && raw.value.boot !== current.session.boot)) {
				this.lose(Value.Check(ControlRefusal, raw.value) ? raw.value.reason : "bridge boot changed");

				return;
			}
		}

		if (this.clock.now() >= current.expiresAt) this.lose(raw.isErr() ? raw.error.message : "renewal lease elapsed");
		else this.schedule(epoch);
	}

	submit(command: SubmitCommand, input: InputBody): PortResult<AdmissionReceipt> {
		const current = this.current;

		if (current === null) return Promise.resolve(this.error("session lost"));

		const sent = current.sender.then(() => {
			if (this.current !== current) return this.error<AdmissionReceipt>("session lost");

			if (input.hold !== undefined) input.hold_ms = Math.min(input.hold_ms ?? 5000, Math.max(1, Math.floor(command.deadline - this.now())));

			return this.send(command, input);
		});

		current.sender = sent.then(() => undefined);

		return sent;
	}

	private async send(command: SubmitCommand, input: InputBody): PortResult<AdmissionReceipt> {
		const response = await this.request("/input", {
			session: command.session,
			generation: command.generation,
			sequence: command.sequence,
			commandId: command.commandId,
			deadlineMs: Math.floor(command.deadline),
			input,
		});

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

		if (response.value.status === 400 && raw.isOk() && Value.Check(ControlRefusal, raw.value) && raw.value.reason === "bad-request")
			return Result.ok({ commandId: command.commandId, boot: bootId(raw.value.boot), duplicate: false, result: "rejected", reason: "unknown-input" });

		if (raw.isErr() || !Value.Check(Receipt, raw.value)) return this.error("input receipt unreadable");
		const body = raw.value;
		const common = { commandId: commandId(body.commandId), boot: bootId(body.boot), duplicate: body.duplicate };

		return Result.ok(body.result === "admitted" ? { ...common, result: "admitted", admittedAt: bridgeInstant(body.nowMs) } : { ...common, result: "rejected", reason: refusal(body.reason) });
	}

	async revoke(session: ControlSessionId): PortResult<StopReceipt> {
		const response = await this.request("/control/stop", { session });

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

		if (raw.isErr() || !Value.Check(Stopped, raw.value)) return this.error("stop refused or unreadable");

		return Result.ok({ generation: raw.value.generation, installedAt: bridgeInstant(raw.value.fencedAtMs) });
	}

	/** Ends control session `session` if it is still the bridge's, which releases its keys; one that ended already or was replaced by a newer one is left alone. */
	async release(session: ControlSessionId): PortResult<"released" | "not-held"> {
		const response = await this.request("/control/release", { session });

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

		if (raw.isErr()) return this.error("release unreadable");

		if (Value.Check(ControlRefusal, raw.value)) return Result.ok("not-held");

		return response.value.ok && Value.Check(Type.Object(Stamp), raw.value) ? Result.ok("released") : this.error("release refused or unreadable");
	}

	async status(): PortResult<InputStatus> {
		const response = await this.request("/control/status");

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

		if (raw.isErr() || !Value.Check(Status, raw.value)) return this.error("status unreadable");
		const body = raw.value;

		const commands = body.commands.map((c): CommandStatus => {
			const status: CommandStatus = { commandId: commandId(c.receipt.commandId), state: c.state, receivedAt: bridgeInstant(c.receipt.nowMs) };

			if (c.reason !== undefined) status.reason = refusal(c.reason);

			if (c.appliedAtMs !== undefined) status.appliedAt = bridgeInstant(c.appliedAtMs);

			if (c.endedAtMs !== undefined) status.endedAt = bridgeInstant(c.endedAtMs);

			if (c.turn !== undefined) status.turn = { yaw: c.turn.yawDeg, pitch: c.turn.pitchDeg };

			if (c.moved !== undefined) status.moved = { dx: c.moved.dx, dy: c.moved.dy, dz: c.moved.dz };

			if (c.firstFrame !== undefined) status.firstFrame = { seq: c.firstFrame.id, at: bridgeInstant(c.firstFrame.atMs) };

			return status;
		});

		return Result.ok({
			boot: bootId(body.boot),
			generation: body.generation,
			held: body.heldKeys.filter((key): key is BridgeKey => Value.Check(HoldKey, key)),
			releasedAt: body.lastReleaseAtMs == null ? null : bridgeInstant(body.lastReleaseAtMs),
			commands,
			pace: body.fps === undefined || body.tickIntervalMs === undefined ? null : { fps: body.fps, tickIntervalMs: body.tickIntervalMs },
		});
	}

	private cancel(): void {
		this.epoch++;
	}

	/** Stops renewing and releases the session. Throws when the release did not reach the bridge or the bridge failed it; a session that had lapsed or was replaced is no failure. */
	async close(): Promise<void> {
		this.cancel();
		const current = this.current;
		this.current = null;

		if (current === null) return;
		const released = await this.release(current.session.id);

		if (released.isErr()) throw released.error;
	}
}
