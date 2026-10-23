import { Type } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { Result } from "better-result";
import { bootId, bridgeInstant, commandId, controlSessionId, type ControlSessionId } from "../ids.ts";
import { PortError, type AdmissionReceipt, type ControlSession, type InputStatus, type CommandStatus, type PortResult, type StopReceipt, type SubmitCommand, type SubmitRefusal } from "../port.ts";
import type { InputBody } from "./bridge-port.ts";

const Lease = Type.Object({ id: Type.String(), expiresAtMs: Type.Number() });

const Stamp = { boot: Type.String(), nowMs: Type.Number() };

const Acquired = Type.Object({ ...Stamp, session: Type.String(), generation: Type.Integer(), lease: Lease });

const Renewed = Type.Object({ ...Stamp, generation: Type.Integer(), lease: Lease });

const Stopped = Type.Object({ ...Stamp, generation: Type.Integer(), fencedAtMs: Type.Number() });

const Reasons = Type.Union(["no-session", "foreign-session", "lease-expired", "stale-generation", "bad-sequence", "expired", "queue-full", "bad-request", "stale-screen"].map((s) => Type.Literal(s)));

const Receipt = Type.Object({ ...Stamp, commandId: Type.String(), duplicate: Type.Boolean(), result: Type.Union([Type.Literal("admitted"), Type.Literal("rejected")]), reason: Type.Optional(Reasons) });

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
		}),
	),
	heldKeys: Type.Array(Type.Union(["forward", "back", "left", "right", "jump", "sneak", "sprint", "attack", "use"].map((s) => Type.Literal(s)))),
	lastReleaseAtMs: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
});

const refusal = (reason: string | undefined): SubmitRefusal => {
	switch (reason) {
		case "expired":
		case "bad-sequence":
		case "queue-full":
		case "stale-screen":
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

export const CONTROL_LEASE_MS = 1000;

const RENEW_MS = 300;

type ControlBody =
	| { leaseMs: number }
	| { session: ControlSessionId; leaseId: string; leaseMs: number }
	| { session: ControlSessionId }
	| { session: ControlSessionId; generation: number; sequence: number; commandId: string; deadlineMs: number; input: InputBody };

type Request = (path: string, body?: ControlBody) => PortResult<Response>;

export class ModControl {
	private current: { session: ControlSession; lease: string } | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private epoch = 0;

	constructor(
		private readonly request: Request,
		private readonly setBoot: (boot: string) => void,
	) {}

	async time(): PortResult<ReturnType<typeof bridgeInstant>> {
		const response = await this.request("/control/status");

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

		if (raw.isErr() || !Value.Check(Status, raw.value)) return this.error("status unreadable");
		this.setBoot(raw.value.boot);

		return Result.ok(bridgeInstant(raw.value.nowMs));
	}

	private error<T>(message: string): Result<T, PortError> {
		return Result.err(new PortError({ message: `control session: ${message}` }));
	}

	async acquire(): PortResult<ControlSession> {
		this.cancel();
		const epoch = this.epoch;
		const response = await this.request("/control/acquire", { leaseMs: CONTROL_LEASE_MS });

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

		if (raw.isErr() || !Value.Check(Acquired, raw.value)) return this.error("acquire refused or unreadable");
		const body = raw.value;
		const session = { id: controlSessionId(body.session), generation: body.generation, boot: bootId(body.boot) };
		this.setBoot(body.boot);
		this.current = { session, lease: body.lease.id };
		this.schedule(epoch);

		return Result.ok(session);
	}

	private schedule(epoch: number): void {
		this.timer = setTimeout(() => void this.renew(epoch), RENEW_MS);
		this.timer.unref();
	}

	private async renew(epoch: number): Promise<void> {
		const current = this.current;

		if (epoch !== this.epoch || current === null) return;
		const response = await this.request("/control/renew", { session: current.session.id, leaseId: current.lease, leaseMs: CONTROL_LEASE_MS });

		if (epoch !== this.epoch) return;

		if (response.isErr()) {
			this.current = null;

			return;
		}

		const raw = await Result.tryPromise(() => response.value.json());

		if (epoch !== this.epoch) return;

		if (raw.isErr() || !Value.Check(Renewed, raw.value) || raw.value.boot !== current.session.boot) {
			this.current = null;

			return;
		}

		current.lease = raw.value.lease.id;
		this.schedule(epoch);
	}

	async submit(command: SubmitCommand, input: InputBody): PortResult<AdmissionReceipt> {
		const response = await this.request("/input", { session: command.session, generation: command.generation, sequence: command.sequence, commandId: command.commandId, deadlineMs: Math.floor(command.deadline), input });

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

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

	async status(): PortResult<InputStatus> {
		const response = await this.request("/control/status");

		if (response.isErr()) return Result.err(response.error);
		const raw = await Result.tryPromise(() => response.value.json());

		if (raw.isErr() || !Value.Check(Status, raw.value)) return this.error("status unreadable");
		const body = raw.value;

		const commands = body.commands.map((c): CommandStatus => {
			const status: CommandStatus = { commandId: commandId(c.receipt.commandId), state: c.state };

			if (c.reason !== undefined) status.reason = refusal(c.reason);

			if (c.appliedAtMs !== undefined) status.appliedAt = bridgeInstant(c.appliedAtMs);

			if (c.endedAtMs !== undefined) status.endedAt = bridgeInstant(c.endedAtMs);

			return status;
		});

		return Result.ok({ boot: bootId(body.boot), generation: body.generation, held: body.heldKeys, releasedAt: body.lastReleaseAtMs == null ? null : bridgeInstant(body.lastReleaseAtMs), commands });
	}

	private cancel(): void {
		this.epoch++;

		if (this.timer !== null) clearTimeout(this.timer);
		this.timer = null;
	}

	async close(): Promise<void> {
		this.cancel();
		const current = this.current;
		this.current = null;

		if (current !== null) await this.request("/control/release", { session: current.session.id });
	}
}
