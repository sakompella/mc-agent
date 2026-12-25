import net from "node:net";
import { Cause, Console, Context, Duration, Effect, FileSystem, Layer, Queue, Redacted, Schema, Semaphore } from "effect";
import { Argument, Command } from "effect/cli";
import { type GameSet, Sets } from "./site.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

export const KIND_AUTH = 3;

export const KIND_COMMAND = 2;

/** A packet of a kind the server answers with the same id. The server reads one request at a time, so one sent after the first packet of an answer is echoed after the last. */
export const KIND_ECHO = 0;

const DEFAULT_TIMEOUT = Duration.seconds(30);

const HEADER_BYTES = 10;

/** The game cuts an answer every 4096 characters, each at most three bytes of UTF-8. */
const MAX_LENGTH = HEADER_BYTES + 4096 * 3;

export class RconUnavailable extends Schema.TaggedError<RconUnavailable>()("RconUnavailable", {
	host: Schema.String,
	port: Schema.Int,
	reason: Schema.String,
}) {
	override get message(): string {
		return `RCON ${this.host}:${this.port}: ${this.reason}`;
	}
}

export interface RconTarget {
	readonly host: string;
	readonly port: number;
	readonly password: Redacted.Redacted<string>;
}

export interface Packet {
	readonly id: number;
	readonly kind: number;
	readonly body: string;
}

/** A packet as the Source RCON protocol puts it on the wire: a little-endian length, the id and kind, the body and two NULs. */
export const encodePacket = (packet: Packet): Buffer => {
	const body = Buffer.from(packet.body);
	const wire = Buffer.alloc(4 + HEADER_BYTES + body.length);

	wire.writeInt32LE(HEADER_BYTES + body.length, 0);
	wire.writeInt32LE(packet.id, 4);
	wire.writeInt32LE(packet.kind, 8);
	body.copy(wire, 12);

	return wire;
};

/** The whole packets at the start of `buffer`, and the bytes of the packet still arriving after them. Throws at a length no packet has. */
export const splitPackets = (buffer: Buffer) => {
	const packets: Array<Packet> = [];
	let at = 0;

	while (buffer.length - at >= 4) {
		const length = buffer.readInt32LE(at);

		if (length < HEADER_BYTES || length > MAX_LENGTH) throw new Error(`a packet of ${length} bytes, not ${HEADER_BYTES} to ${MAX_LENGTH}`);

		if (buffer.length - at < 4 + length) break;

		packets.push({ id: buffer.readInt32LE(at + 4), kind: buffer.readInt32LE(at + 8), body: buffer.toString("utf8", at + 12, at + 4 + length - 2) });
		at += 4 + length;
	}

	return { packets, rest: buffer.subarray(at) };
};

/** The password a server host keeps for its own RCON, which a set without MC_RCON_PASSWORD falls back to. */
export const rconTarget = (set: GameSet, root: string): Effect.Effect<RconTarget, RconUnavailable, FileSystem.FileSystem> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		const password =
			set.rconPassword ??
			(yield* fs.readFileString(`${root}/server/.rcon-password`).pipe(
				Effect.map((text) => Redacted.make(text.trim())),
				Effect.mapError(() => new RconUnavailable({ host: set.serverHost, port: set.rconPort, reason: "the set has no MC_RCON_PASSWORD and server/.rcon-password is unreadable" })),
			));

		return { host: set.serverHost, port: set.rconPort, password };
	});

export class Rcon extends Context.Service<Rcon, { command(text: string): Effect.Effect<string, RconUnavailable> }>()("lamo/tools/Rcon") {
	/** One authenticated connection, closed with the layer's scope. Commands run one at a time; each, and the connection, gives up after `timeout`. */
	static readonly layer = (target: RconTarget, timeout: Duration.Input = DEFAULT_TIMEOUT): Layer.Layer<Rcon, RconUnavailable> =>
		Layer.effect(
			Rcon,
			Effect.gen(function* () {
				const unavailable = (reason: string): RconUnavailable => new RconUnavailable({ host: target.host, port: target.port, reason });
				const inbox = yield* Queue.unbounded<Packet, RconUnavailable>();

				const socket = yield* Effect.acquireRelease(
					Effect.sync(() => net.createConnection({ host: target.host, port: target.port })),
					(connection) => Effect.sync(() => connection.destroy()),
				);

				const withinTimeout = <A>(effect: Effect.Effect<A, RconUnavailable>): Effect.Effect<A, RconUnavailable> =>
					effect.pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(unavailable("timed out")) }));

				yield* withinTimeout(
					Effect.callback<void, RconUnavailable>((resume) => {
						let pending: Buffer = Buffer.alloc(0);

						const lost = (reason: string): void => {
							resume(Effect.fail(unavailable(reason)));
							Queue.failCauseUnsafe(inbox, Cause.fail(unavailable(reason)));
						};

						socket.on("data", (chunk) => {
							try {
								const arrived = splitPackets(Buffer.concat([pending, Buffer.from(chunk)]));

								pending = arrived.rest;

								for (const packet of arrived.packets) Queue.offerUnsafe(inbox, packet);
							} catch (error) {
								lost(String(error));
								socket.destroy();
							}
						});
						socket.on("error", (error) => lost(error.message));
						socket.on("close", () => lost("connection closed"));
						socket.once("connect", () => resume(Effect.void));
					}),
				);

				let lastId = 0;

				const request = (kind: number, body: string, answers: (reply: Packet, sent: number) => boolean) =>
					Effect.gen(function* () {
						lastId += 1;

						const sent = lastId;

						yield* Effect.sync(() => socket.write(encodePacket({ id: sent, kind, body })));

						while (true) {
							const reply = yield* Queue.take(inbox);

							if (answers(reply, sent)) return reply;
						}
					});

				const answer = (text: string) =>
					Effect.gen(function* () {
						const sent = lastId + 1;
						const echoed = sent + 1;

						lastId = echoed;
						yield* Effect.sync(() => socket.write(encodePacket({ id: sent, kind: KIND_COMMAND, body: text })));

						let reply = "";
						let asked = false;

						while (true) {
							const packet = yield* Queue.take(inbox);

							if (packet.id === echoed) return reply;

							if (packet.id !== sent) continue;

							reply += packet.body;

							if (!asked) {
								asked = true;
								yield* Effect.sync(() => socket.write(encodePacket({ id: echoed, kind: KIND_ECHO, body: "" })));
							}
						}
					});

				const granted = yield* withinTimeout(request(KIND_AUTH, Redacted.value(target.password), (reply) => reply.kind === KIND_COMMAND));

				if (granted.id === -1) return yield* unavailable("authentication failed");

				const oneAtATime = yield* Semaphore.make(1);

				return Rcon.of({
					command: (text) => answer(text).pipe(withinTimeout, oneAtATime.withPermits(1)),
				});
			}),
		);
}

if (import.meta.main) {
	const command = Command.make("rcon", { words: Argument.String("command").pipe(Argument.variadic({ min: 1 })) }, ({ words }) =>
		Effect.gen(function* () {
			const set = yield* (yield* Sets).selected;
			const target = yield* rconTarget(set, CHECKOUT);
			const reply = yield* Rcon.use((rcon) => rcon.command(words.join(" "))).pipe(Effect.provide(Rcon.layer(target)));

			yield* Console.log(reply);
		}).pipe(
			Effect.catchTag("RconUnavailable", (error) => Effect.fail(fail("rcon", error.message))),
			Effect.provide(Sets.layer(CHECKOUT, process.env)),
		),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
