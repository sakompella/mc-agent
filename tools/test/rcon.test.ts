import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Duration, Effect, Layer, Redacted } from "effect";
import type { Scope } from "effect";
import { encodePacket, KIND_COMMAND, Rcon, type RconTarget, RconUnavailable, splitPackets } from "../src/rcon.ts";
import { type FakeRcon, fakeRcon } from "../src/testing/fake-rcon.ts";

const targetOf = (port: number, password = "secret"): RconTarget => ({ host: "127.0.0.1", port, password: Redacted.make(password) });

const against = <A, E>(server: FakeRcon, program: Effect.Effect<A, E, Rcon>, timeout?: Duration.Input): Effect.Effect<A, E | RconUnavailable, Scope.Scope> =>
	Effect.provide(program, Rcon.layer(targetOf(server.port), timeout));

/** A server that writes `wire` to every connection; its port. */
const answering = (wire: Buffer): Effect.Effect<number, never, Scope.Scope> =>
	Effect.acquireRelease(
		Effect.sync(() => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: (socket) => void socket.write(wire), data: () => undefined } })),
		(server) => Effect.sync(() => server.stop(true)),
	).pipe(Effect.map((server) => server.port));

const packet = gs.composite((tc) => ({
	id: tc.draw(gs.integers({ minValue: -(2 ** 31), maxValue: 2 ** 31 - 1 })),
	kind: tc.draw(gs.integers({ minValue: 0, maxValue: 3 })),
	body: tc.draw(gs.text({ maxSize: 40 })),
}));

test("packets cut anywhere along the stream come out whole and in order", () => {
	hegel.test((tc) => {
		const sent = tc.draw(gs.arrays(packet, { maxSize: 6 }));
		const stream = Buffer.concat(sent.map(encodePacket));
		const cuts = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: stream.length }), { maxSize: 8 })).toSorted((a, b) => a - b);
		const received = [];
		let pending: Buffer = Buffer.alloc(0);
		let from = 0;

		for (const to of [...cuts, stream.length]) {
			const arrived = splitPackets(Buffer.concat([pending, stream.subarray(from, to)]));

			received.push(...arrived.packets);
			pending = arrived.rest;
			from = to;
		}

		expect(received).toEqual(sent);
		expect(pending.length).toBe(0);
	});
}, 60_000);

test("a command is answered with its own reply, in the order sent", async () => {
	const replies = await Effect.gen(function* () {
		const server = yield* fakeRcon("secret", (command) => ({ text: `re: ${command}` }));

		const answers = yield* against(
			server,
			Effect.gen(function* () {
				const rcon = yield* Rcon;

				return [yield* rcon.command("list"), yield* rcon.command("say hi")];
			}),
		);

		return [...answers, server.commands];
	}).pipe(Effect.scoped, Effect.runPromise);

	expect(replies).toEqual(["re: list", "re: say hi", ["list", "say hi"]]);
});

test("an answer the server splits into several packets is read whole, even when its packets are slow", async () => {
	const text = "x".repeat(23);

	const replies = await Effect.gen(function* () {
		const server = yield* fakeRcon("secret", (command) => ({ text: `${command}:${text}`, packetSize: 5, delayMs: 40 }));

		return yield* against(
			server,
			Effect.gen(function* () {
				const rcon = yield* Rcon;

				return [yield* rcon.command("a"), yield* rcon.command("b")];
			}),
		);
	}).pipe(Effect.scoped, Effect.runPromise);

	expect(replies).toEqual([`a:${text}`, `b:${text}`]);
});

test("a wrong password is RconUnavailable, not a connection", async () => {
	const failure = await Effect.gen(function* () {
		const server = yield* fakeRcon("secret", () => ({ text: "" }));

		return yield* Effect.flip(Layer.build(Rcon.layer(targetOf(server.port, "wrong"))));
	}).pipe(Effect.scoped, Effect.runPromise);

	expect(failure._tag).toBe("RconUnavailable");
	expect(failure.reason).toContain("authentication");
});

test("nothing listening is RconUnavailable", async () => {
	const failure = await Effect.flip(Layer.build(Rcon.layer(targetOf(1)))).pipe(Effect.scoped, Effect.runPromise);

	expect(failure._tag).toBe("RconUnavailable");
});

test("the late reply to a command that gave up is not taken for the next command's", async () => {
	const replies = await Effect.gen(function* () {
		const server = yield* fakeRcon("secret", (command) => ({ text: `re: ${command}`, delayMs: command === "slow" ? 150 : 0 }));

		return yield* against(
			server,
			Effect.gen(function* () {
				const rcon = yield* Rcon;

				yield* rcon.command("slow").pipe(Effect.timeout(30), Effect.ignore);

				const next = yield* rcon.command("fast");

				yield* Effect.sleep(250);

				return [next, yield* rcon.command("after")];
			}),
		);
	}).pipe(Effect.scoped, Effect.runPromise);

	expect(replies).toEqual(["re: fast", "re: after"]);
});

test("a server that stops answering fails the command after the timeout", async () => {
	const failure = await Effect.gen(function* () {
		const server = yield* fakeRcon("secret", () => ({ text: "late", delayMs: 5000 }));

		return yield* against(
			server,
			Effect.flatMap(Rcon, (rcon) => Effect.flip(rcon.command("list"))),
			Duration.millis(60),
		);
	}).pipe(Effect.scoped, Effect.runPromise);

	expect(failure.reason).toBe("timed out");
});

test("a length no packet has closes the connection as RconUnavailable instead of looping or waiting for it", async () => {
	for (const length of [-4, 0, 9, 1_000_000_000]) {
		const wire = Buffer.alloc(16);

		wire.writeInt32LE(length, 0);

		const failure = await Effect.gen(function* () {
			const port = yield* answering(wire);

			return yield* Effect.flip(Layer.build(Rcon.layer(targetOf(port), Duration.seconds(5))));
		}).pipe(Effect.scoped, Effect.runPromise);

		expect(failure.reason).toContain(`a packet of ${length} bytes`);
	}
});

test("a packet as long as the game writes one, 4096 characters of three bytes each, is read whole", async () => {
	const text = "\u20ac".repeat(4096);

	const reply = await Effect.gen(function* () {
		const server = yield* fakeRcon("secret", () => ({ text }));

		return yield* against(
			server,
			Effect.flatMap(Rcon, (rcon) => rcon.command("list")),
		);
	}).pipe(Effect.scoped, Effect.runPromise);

	expect(reply).toBe(text);
});

test("a host that never answers the connection is RconUnavailable after the timeout, not the system's", async () => {
	const unanswered = { host: "192.0.2.1", port: 25_575, password: Redacted.make("secret") };
	const failure = await Effect.flip(Layer.build(Rcon.layer(unanswered, Duration.millis(200)))).pipe(Effect.scoped, Effect.runPromise);

	expect(failure._tag).toBe("RconUnavailable");
}, 5000);

test("an encoded command is what the protocol says: length, id, kind, body, two NULs", () => {
	expect(encodePacket({ id: 7, kind: KIND_COMMAND, body: "list" })).toEqual(Buffer.from([14, 0, 0, 0, 7, 0, 0, 0, 2, 0, 0, 0, 108, 105, 115, 116, 0, 0]));
});

test("the command line sends its words as one command to the selected set's server and prints the reply", async () => {
	const [printed, commands] = await Effect.gen(function* () {
		const server = yield* fakeRcon("secret", (command) => ({ text: `re: ${command}` }));
		const environment = { ...process.env, LAMO_SET: "lamo", MC_SERVER_HOST: "127.0.0.1", MC_RCON_PORT: String(server.port), MC_RCON_PASSWORD: "secret" };

		const run = yield* Effect.promise(async () => {
			const child = Bun.spawn(["bun", `${import.meta.dir}/../src/rcon.ts`, "whitelist", "add tb_alpha"], { env: environment, stdout: "pipe" });

			return [await new Response(child.stdout).text(), await child.exited] as const;
		});

		return [run, server.commands] as const;
	}).pipe(Effect.scoped, Effect.runPromise);

	expect(printed).toEqual(["re: whitelist add tb_alpha\n", 0]);
	expect(commands).toEqual(["whitelist add tb_alpha"]);
});
