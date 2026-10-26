import net from "node:net";
import { Effect, Scope } from "effect";
import { encodePacket, KIND_AUTH, KIND_COMMAND, splitPackets } from "../rcon.ts";

export interface FakeRconReply {
	readonly text: string;
	readonly delayMs?: number;
	/** The text goes out in packets of at most this many characters, as the game splits a long answer. */
	readonly packetSize?: number;
}

export interface FakeRcon {
	readonly port: number;
	/** The commands received, in order. */
	readonly commands: ReadonlyArray<string>;
}

/**
 * An in-process RCON server as the game's answers it: an empty reply, then the verdict, to an authentication (id -1 for a wrong
 * password), and a reply with the request's id to a command. `reply` says what a command is answered with, and after how long.
 */
export const fakeRcon = (password: string, reply: (command: string) => FakeRconReply): Effect.Effect<FakeRcon, never, Scope.Scope> =>
	Effect.acquireRelease(
		Effect.callback<{ readonly server: net.Server; readonly open: Set<net.Socket>; readonly port: number; readonly commands: Array<string> }>((resume) => {
			const commands: Array<string> = [];
			const open = new Set<net.Socket>();

			const server = net.createServer((connection) => {
				let pending: Buffer = Buffer.alloc(0);
				let tail = Promise.resolve();

				const later = (write: () => void, delayMs = 0): void => {
					tail = tail.then(() => new Promise<void>((done) => setTimeout(() => (write(), done()), delayMs)));
				};

				open.add(connection);

				connection.on("error", () => connection.destroy());
				connection.on("data", (chunk) => {
					const arrived = splitPackets(Buffer.concat([pending, Buffer.from(chunk)]));

					pending = arrived.rest;

					for (const packet of arrived.packets) {
						if (packet.kind === KIND_AUTH) {
							connection.write(encodePacket({ id: packet.id, kind: 0, body: "" }));
							connection.write(encodePacket({ id: packet.body === password ? packet.id : -1, kind: KIND_COMMAND, body: "" }));
						} else if (packet.kind === KIND_COMMAND) {
							commands.push(packet.body);

							const answer = reply(packet.body);
							const size = answer.packetSize ?? Math.max(answer.text.length, 1);

							for (let from = 0; from === 0 || from < answer.text.length; from += size) {
								later(() => connection.write(encodePacket({ id: packet.id, kind: 0, body: answer.text.slice(from, from + size) })), from === 0 ? answer.delayMs : 0);
							}
						} else {
							later(() => connection.write(encodePacket({ id: packet.id, kind: 0, body: `Unknown request ${packet.kind.toString(16)}` })));
						}
					}
				});
			});

			server.listen(0, "127.0.0.1", () => {
				// SAFETY: a server listening on a TCP port reports an AddressInfo.
				const { port } = server.address() as net.AddressInfo;

				resume(Effect.succeed({ server, open, port, commands }));
			});
		}),
		({ server, open }) =>
			Effect.sync(() => {
				for (const connection of open) connection.destroy();
				server.close();
			}),
	).pipe(Effect.map(({ port, commands }) => ({ port, commands })));
