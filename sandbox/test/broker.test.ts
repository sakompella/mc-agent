import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "better-result";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { respond, startBroker, type Trace, traceFile } from "../src/broker.ts";
import { KINDS, type Response } from "../src/protocol.ts";

type Fields = Record<string, string | number | boolean | null>;

type Traced = { event: string; fields: Fields };

type MemoryTrace = { trace: Trace; records: Traced[] };

const memoryTrace = (): MemoryTrace => {
	const records: Traced[] = [];

	return {
		records,
		trace: {
			append: (event, fields) => {
				records.push({ event, fields });

				return Result.ok(records.length);
			},
		},
	};
};

const reply = (line: string, trace: Trace): Response => JSON.parse(respond(line, trace));

const drawId = (tc: hegel.TestCase): string => tc.draw(gs.text({ minSize: 1, maxSize: 64 }));

const EVENTS = gs.tuples(gs.sampledFrom(["a", "m", "z"]), gs.text({ alphabet: "abcdefghijklmnopqrstuvwxyz0123456789_.-", maxSize: 63 })).map(([head, tail]) => `${head}${tail}`);

const drawFields = (tc: hegel.TestCase): Fields =>
	Object.fromEntries(tc.draw(gs.arrays(gs.tuples(gs.text({ maxSize: 64 }), gs.oneOf<string | number | boolean | null>(gs.text({ maxSize: 40 }), gs.integers(), gs.booleans(), gs.just(null))), { maxSize: 8 })));

describe("what the broker answers", () => {
	test("a ping gets a pong under the same id", () => {
		hegel.test((tc) => {
			const id = drawId(tc);

			expect(reply(JSON.stringify({ id, kind: "ping" }), memoryTrace().trace)).toEqual({ id, ok: true, result: { pong: true } });
		});
	});

	test("a request of any kind outside the closed set is refused as unknown, whatever else it carries, and leaves no trace", () => {
		hegel.test((tc) => {
			const kind = tc.draw(gs.text()).concat("!");
			const { trace, records } = memoryTrace();
			const id = drawId(tc);
			const response = reply(JSON.stringify({ ...drawFields(tc), id, kind }), trace);

			expect(KINDS.includes(kind)).toBe(false);
			expect(response).toMatchObject({ ok: false, error: { code: "unknown-kind" } });
			expect(records).toEqual([]);
		});
	});

	test("an extra property on a known kind is refused, so the set of requests stays closed", () => {
		hegel.test((tc) => {
			const kind = tc.draw(gs.sampledFrom(["ping", "log"]));
			const extra = tc.draw(gs.sampledFrom(["cmd", "argv", "image", "spawn", "extra"]));
			const { trace, records } = memoryTrace();
			const response = reply(JSON.stringify({ id: "1", kind, event: "ok", [extra]: "x" }), trace);

			expect(response).toMatchObject({ ok: false, error: { code: "bad-request" } });
			expect(records).toEqual([]);
		});
	});

	test("any line at all gets exactly one JSON line back, and a refusal never reaches the trace", () => {
		hegel.test((tc) => {
			const line = tc.draw(gs.oneOf(gs.text(), gs.text().map((s) => JSON.stringify({ kind: s })), gs.text().map((s) => JSON.stringify([s]))));
			const { trace, records } = memoryTrace();
			const text = respond(line, trace);

			expect(text.endsWith("\n") && !text.slice(0, -1).includes("\n")).toBe(true);

			if (!JSON.parse(text).ok) expect(records).toEqual([]);
		});
	});

	test("each log request is traced once, in order, with its event and fields, and answered with its number", () => {
		hegel.test((tc) => {
			const { trace, records } = memoryTrace();
			const sent = tc.draw(gs.arrays(EVENTS, { maxSize: 6 })).map((event) => ({ event, fields: drawFields(tc) }));
			const answers = sent.map(({ event, fields }, i) => reply(JSON.stringify({ id: `r${i}`, kind: "log", event, fields }), trace));

			expect(records).toEqual(sent);
			expect(answers).toEqual(sent.map((_, i) => ({ id: `r${i}`, ok: true, result: { seq: i + 1 } })));
		});
	});
});

const dirs: string[] = [];

const privateDir = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "broker-test-"));

	dirs.push(dir);

	return dir;
};

afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Writes each string to the socket, in turn, and collects reply lines until `count` have come. */
const exchange = (socketPath: string, writes: readonly string[], count: number): Promise<string[]> =>
	new Promise((resolve) => {
		const lines: string[] = [];
		let pending = "";

		void Bun.connect({
			unix: socketPath,
			socket: {
				open: async (socket) => {
					for (const text of writes) {
						socket.write(text);
						await Bun.sleep(5);
					}
				},
				data: (socket, chunk) => {
					const parts = (pending + chunk.toString()).split("\n");

					pending = parts.pop() ?? "";
					lines.push(...parts);

					if (lines.length >= count) {
						socket.end();
						resolve(lines);
					}
				},
				close: () => resolve(lines),
			},
		});
	});

describe("the broker on a unix socket", () => {
	test("answers ping and log, and writes the trace file beside the socket, one JSON line per log", async () => {
		const dir = privateDir();
		const tracePath = join(dir, "trace.jsonl");
		const broker = startBroker(join(dir, "broker.sock"), traceFile(tracePath, "run-1", () => new Date("2026-10-22T12:00:00Z"))).unwrap();
		const lines = await exchange(broker.socketPath, [`${JSON.stringify({ id: "a", kind: "ping" })}\n${JSON.stringify({ id: "b", kind: "log", event: "probe.start", fields: { n: 1 } })}\n`], 2);

		broker.stop();
		expect(lines.map((l) => JSON.parse(l))).toEqual([
			{ id: "a", ok: true, result: { pong: true } },
			{ id: "b", ok: true, result: { seq: 1 } },
		]);
		expect(readFileSync(tracePath, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l))).toEqual([{ ts: "2026-10-22T12:00:00.000Z", run: "run-1", seq: 1, kind: "log", event: "probe.start", fields: { n: 1 } }]);
		expect(statSync(tracePath).mode & 0o777).toBe(0o600);
	});

	test("reads a request split across writes, and keeps answering after a bad line", async () => {
		const dir = privateDir();
		const broker = startBroker(join(dir, "broker.sock"), memoryTrace().trace).unwrap();
		const request = JSON.stringify({ id: "x", kind: "ping" });
		const lines = await exchange(broker.socketPath, ["not json\n", request.slice(0, 7), `${request.slice(7)}\n`], 2);

		broker.stop();
		expect(lines.map((l) => JSON.parse(l))).toEqual([
			{ id: null, ok: false, error: { code: "bad-json", message: "the line is not JSON" } },
			{ id: "x", ok: true, result: { pong: true } },
		]);
	});

	test("refuses a line longer than the limit and hangs up", async () => {
		const dir = privateDir();
		const broker = startBroker(join(dir, "broker.sock"), memoryTrace().trace).unwrap();
		const lines = await exchange(broker.socketPath, ["x".repeat(70_000)], 1);

		broker.stop();
		expect(JSON.parse(lines[0] ?? "null")).toMatchObject({ ok: false, error: { code: "too-large" } });
	});

	test("takes a socket that any local uid may connect to, but only in a directory closed to group and others", () => {
		const dir = privateDir();
		const broker = startBroker(join(dir, "broker.sock"), memoryTrace().trace).unwrap();

		expect(statSync(broker.socketPath).mode & 0o777).toBe(0o666);
		broker.stop();

		const open = join(dir, "open");

		mkdirSync(open);
		chmodSync(open, 0o755);
		expect(startBroker(join(open, "broker.sock"), memoryTrace().trace).isErr()).toBe(true);
	});

	test("stopping removes the socket file", () => {
		const dir = privateDir();
		const broker = startBroker(join(dir, "broker.sock"), memoryTrace().trace).unwrap();

		broker.stop();
		expect(() => statSync(broker.socketPath)).toThrow();
	});
});
