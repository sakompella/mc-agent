import { Type } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { Result } from "better-result";
import { bootId, bridgeInstant, commandId, type ControlSessionId } from "./ids.ts";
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
import { ControlRefusal, LeaseBody, Reasons, Stamp, type ControlRequest } from "./control-wire.ts";
import { LeaseKeeper, type LeaseFactory, type Lease, type RenewalEvent } from "./lease.ts";
import { OrderedSender } from "./ordered-sender.ts";

const Stopped = Type.Object({ ...Stamp, generation: Type.Integer(), fencedAtMs: Type.Number() });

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
	lease: Type.Optional(Type.Union([LeaseBody, Type.Null()])),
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

/** The mod's control session: its clock, ordered input and stop, and the lease, which `lease` keeps (by default on this thread). A lost session can be taken again with `retake`. */
export class ModControl {
	private current: { session: ControlSession; sender: OrderedSender } | null = null;
	private offset = 0;
	private readonly lease: Lease;

	constructor(
		private readonly request: ControlRequest,
		private readonly setBoot: (boot: string) => void,
		private readonly clock: Clock = systemClock,
		private readonly onLost: (session: ControlSessionId, loss: ControlLoss) => void = () => undefined,
		onRenewal: (event: RenewalEvent) => void = () => undefined,
		lease: LeaseFactory = (events) => new LeaseKeeper(request, clock, events),
	) {
		this.lease = lease({
			lost: (loss) => {
				if (this.current?.session.id !== loss.session) return;
				this.current = null;
				this.onLost(loss.session, loss);
			},
			renewal: onRenewal,
			sampled: (offset) => {
				this.offset = offset;
			},
		});
	}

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
		const acquired = await this.lease.acquire();

		if (acquired.isErr()) return Result.err(acquired.error);
		const { session, offset } = acquired.value;
		this.setBoot(session.boot);
		this.offset = offset;
		this.current = { session, sender: new OrderedSender() };

		return Result.ok(session);
	}

	/** Takes a new session after `lost` was lost, unless the bridge holds another one now (null): a session that lapsed or still is `lost` is no one else's. */
	async retake(lost: ControlSessionId): PortResult<ControlSession | null> {
		const response = await this.request("/control/status");

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

		if (raw.isErr() || !Value.Check(Status, raw.value)) return this.error("status unreadable");
		const holder = raw.value.session ?? null;

		if (holder !== null && holder !== lost) return Result.ok(null);

		return this.acquire();
	}

	/** The latest mod clock sample, advanced by local time since its request was sent, so it is never behind the mod and a hold sized from it never outlasts its deadline. */
	now(): number {
		return this.clock.now() + this.offset;
	}

	/** Sends `command` through the session's ordered sender. Each send sizes a hold from the time left to the deadline. */
	submit(command: SubmitCommand, input: InputBody, signal?: AbortSignal): PortResult<AdmissionReceipt> {
		const current = this.current;

		if (current === null) return Promise.resolve(this.error("session lost"));

		const send = () => this.send(command, input.hold === undefined ? input : { ...input, hold_ms: Math.min(input.hold_ms ?? 5000, Math.max(1, Math.floor(command.deadline - this.now()))) });

		return current.sender.submit(send, { signal, lost: () => this.current !== current });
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

	/** Stops renewing and releases the session. Throws when the release did not reach the bridge or the bridge failed it; a session that had lapsed or was replaced is no failure. */
	async close(): Promise<void> {
		await this.lease.stop();
		const current = this.current;
		this.current = null;

		if (current === null) return;
		const released = await this.release(current.session.id);

		if (released.isErr()) throw released.error;
	}
}
