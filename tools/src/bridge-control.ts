import { randomUUID } from "node:crypto";
import { Duration, Effect, Ref, Schema, Scope } from "effect";
import { Bridge, type BridgeUnavailable, type Json } from "./bridge.ts";

/** Another sender took control, or the bridge refused an input. */
export class Refused extends Schema.TaggedError<Refused>()("Refused", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

/** The client tick did not end an input in time. It was sent once and is not sent again. */
export class InputNotTaken extends Schema.TaggedError<InputNotTaken>()("InputNotTaken", { commandId: Schema.String }) {
	override get message(): string {
		return `input ${this.commandId} was not taken by the client tick; not retried`;
	}
}

const Lease = Schema.Struct({ id: Schema.String });

const Grant = Schema.Struct({ session: Schema.String, generation: Schema.Int, lease: Lease, nowMs: Schema.Number });

type Grant = Schema.Schema.Type<typeof Grant>;

/** A renewal, or the refusal of one: a lapsed lease is `no-session` and another sender's control is `foreign-session`. */
const Renewal = Schema.Struct({
	result: Schema.optional(Schema.String),
	reason: Schema.optional(Schema.String),
	generation: Schema.optional(Schema.Int),
	lease: Schema.optional(Lease),
	nowMs: Schema.optional(Schema.Number),
});

const Receipt = Schema.Struct({ commandId: Schema.String, result: Schema.String, reason: Schema.optional(Schema.String) });

/** How the client tick ended an input, from `/control/status` (mod/README.md, "Control session"). */
export const CommandRecord = Schema.Struct({
	receipt: Schema.Struct({ commandId: Schema.String }),
	state: Schema.Literals(["queued", "applied", "expired", "revoked", "rejected"]),
	reason: Schema.optional(Schema.String),
	appliedAtMs: Schema.optional(Schema.Number),
	endedAtMs: Schema.optional(Schema.Number),
});

export type CommandRecord = Schema.Schema.Type<typeof CommandRecord>;

const Status = Schema.Struct({ commands: Schema.Array(CommandRecord) });

const Released = Schema.Struct({});

const POLL = Duration.millis(50);

export interface ControlOptions {
	readonly leaseMs?: number;
	/** How long a request, and the wait for the tick to end an input, may take. */
	readonly wait?: Duration.Duration;
}

export interface ControlSession {
	/** Sends one input and waits until the client tick has ended it. */
	apply(input: Json): Effect.Effect<CommandRecord, Refused | InputNotTaken | BridgeUnavailable>;
	/** Renews the lease now and answers the round trip in ms, which a lease has to outlast (#257). */
	readonly renewRtt: Effect.Effect<number, Refused | BridgeUnavailable>;
}

/**
 * Control of the bridge, taken now and given back when the scope closes. A lapsed lease is taken again; control another sender took is not.
 * No input is retried.
 */
export const controlSession = (options: ControlOptions = {}): Effect.Effect<ControlSession, BridgeUnavailable, Bridge | Scope.Scope> =>
	Effect.gen(function* () {
		const bridge = yield* Bridge;
		const leaseMs = options.leaseMs ?? 5000;
		const wait = options.wait ?? Duration.seconds(5);
		const grant = yield* Ref.make<Grant | undefined>(undefined);
		const sequence = yield* Ref.make(0);

		const acquire = Effect.gen(function* () {
			const granted = yield* bridge.call("/control/acquire", Grant, { leaseMs });

			yield* Ref.set(grant, granted);
			yield* Ref.set(sequence, 0);

			return granted;
		});

		const renew = (held: Grant) =>
			Effect.gen(function* () {
				const answer = yield* bridge.call("/control/renew", Renewal, { session: held.session, leaseId: held.lease.id, leaseMs });

				if (answer.result !== "rejected") {
					const renewed = { ...held, generation: answer.generation ?? held.generation, lease: answer.lease ?? held.lease, nowMs: answer.nowMs ?? held.nowMs };

					yield* Ref.set(grant, renewed);

					return renewed;
				}

				return answer.reason === "foreign-session" ? yield* new Refused({ reason: "another sender took control of the bridge" }) : yield* acquire;
			});

		yield* Effect.acquireRelease(acquire, (held) => Effect.flatMap(Ref.get(grant), (current) => bridge.call("/control/release", Released, { session: (current ?? held).session }).pipe(Effect.ignore)));

		const renewRtt = Effect.gen(function* () {
			const held = yield* Ref.get(grant);
			const [took] = yield* Effect.timed(renew(held ?? (yield* acquire)));

			return Duration.toMillis(took);
		});

		const apply = Effect.fn("ControlSession.apply")(function* (input: Json) {
			const held = yield* Ref.get(grant);
			const renewed = yield* renew(held ?? (yield* acquire));
			const commandId = randomUUID().replaceAll("-", "");
			const next = yield* Ref.updateAndGet(sequence, (count) => count + 1);

			const receipt = yield* bridge.call("/input", Receipt, {
				session: renewed.session,
				generation: renewed.generation,
				sequence: next,
				commandId,
				deadlineMs: renewed.nowMs + Math.round(Duration.toMillis(wait)),
				input,
			});

			if (receipt.result !== "admitted") return yield* new Refused({ reason: `input refused: ${receipt.reason ?? receipt.result}` });

			const ended = Effect.gen(function* () {
				while (true) {
					const record = (yield* bridge.call("/control/status", Status)).commands.find((command) => command.receipt.commandId === commandId && command.state !== "queued");

					if (record !== undefined) return record;

					yield* Effect.sleep(POLL);
				}
			});

			return yield* ended.pipe(Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.fail(new InputNotTaken({ commandId })) }));
		});

		return { apply, renewRtt };
	});
