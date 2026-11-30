import { RESOURCE_LIMITS } from "./resource-limits.ts";
import { chmodSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { Result, TaggedError } from "better-result";
import { refusalOf } from "./broker-answer.ts";
import type { Refusal } from "./protocol.ts";

const MAX_LINE_CHARS = 64 * 1024;

export const TOO_LARGE: Refusal = { code: "too-large", message: `a request line is at most ${MAX_LINE_CHARS} characters` };

export class BrokerNotStarted extends TaggedError("BrokerNotStarted")<{ message: string }> {}

/** What a socket does with its connections: answers a line, records a line refused as too large, and lets go of a closed connection. */
export type LineHandlers = { line: (line: string, socket: Socket) => Promise<string>; tooLarge: (socket: Socket) => void; close: (socket: Socket) => void };

/** Serves `handlers` on a unix socket: one JSON request per line, at most 64 KiB, answered in the order the answers are ready. A longer line is refused once, and the connection closed without reading more. */
export const serve = (path: string, mode: number, handlers: LineHandlers): Promise<Result<Server, BrokerNotStarted>> =>
	new Promise((started) => {
		const server = createServer((socket) => {
			socket.setEncoding("utf8");
			socket.on("error", () => socket.destroy());
			socket.on("close", () => handlers.close(socket));
			void (async () => {
				let pending = "";
				const requests = new Set<Promise<void>>();

				for await (const chunk of socket) {
					pending += String(chunk);
					let newline: number;

					while ((newline = pending.indexOf("\n")) >= 0) {
						const line = pending.slice(0, newline);
						pending = pending.slice(newline + 1);

						if (line.length > MAX_LINE_CHARS) {
							handlers.tooLarge(socket);
							socket.end(`${JSON.stringify(refusalOf(null, TOO_LARGE))}\n`);

							return;
						}

						if (line.trim() === "") continue;

						while (requests.size >= RESOURCE_LIMITS.brokerRequestsInFlight) await Promise.race(requests);

						const request = handlers
							.line(line, socket)
							.then(async (answer) => {
								if (!socket.writable) return;
								const bounded = Buffer.byteLength(answer) <= RESOURCE_LIMITS.brokerResponseBytes ? answer : `${JSON.stringify(refusalOf(JSON.parse(line).id ?? null, TOO_LARGE))}\n`;

								if (!socket.write(bounded))
									await new Promise<void>((resolve) => {
										const done = () => {
											socket.off("drain", done);
											socket.off("close", done);
											resolve();
										};

										socket.once("drain", done);
										socket.once("close", done);
									});
							})
							.catch(() => {
								socket.destroy();
							})
							.finally(() => requests.delete(request));

						requests.add(request);
					}

					if (pending.length > MAX_LINE_CHARS) {
						handlers.tooLarge(socket);
						socket.end(`${JSON.stringify(refusalOf(null, TOO_LARGE))}\n`);

						return;
					}
				}

				await Promise.all(requests);
			})().catch(() => socket.destroy());
		});

		server.on("error", (error) => started(Result.err(new BrokerNotStarted({ message: `cannot listen on ${path}: ${String(error)}` }))));
		server.listen(path, () => {
			chmodSync(path, mode);
			started(Result.ok(server));
		});
	});
