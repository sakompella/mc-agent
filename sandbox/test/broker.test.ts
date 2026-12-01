import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { systemClock } from "../src/bridge/clock.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { startBroker } from "../src/broker.ts";
import { Game, programmingBridgePort } from "../src/game.ts";
import { BridgePort } from "../src/bridge/bridge-port.ts";
import { PNG } from "pngjs";
import { LOG_LIMITS, parseSandboxRequest, SANDBOX_KINDS } from "../src/protocol.ts";
import { openTraceFile } from "../src/trace.ts";
import { drawFields } from "./broker-support.ts";
import { rawConnection, rawExecution, simRun, tempRun } from "./support.ts";

test("programming observe requests the source frame; the controller keeps its default size", async () => {
	const queries: URLSearchParams[] = [];
	const image = new PNG({ width: 854, height: 480 });

	image.data.fill(127);

	const png = PNG.sync.write(image);

	const bridge = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			const url = new URL(request.url);

			if (url.pathname === "/control/status") return Response.json({ boot: "mod-boot", nowMs: Date.now() });

			if (url.pathname !== "/frame") return new Response("", { status: 404 });
			queries.push(url.searchParams);

			return new Response(png, { headers: { "X-Frame-Id": "73", "X-Captured-At-Ms": String(Date.now()), "X-Age-Ms": "0" } });
		},
	});

	const options = { baseUrl: bridge.url.toString().replace(/\/$/, ""), token: "test", clock: systemClock };
	const run = tempRun("source-frame-");
	const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
	const game = new Game(programmingBridgePort(options), systemClock);
	const broker = (await startBroker({ run: "source-frame", socketPath: run.layout.socket, runtimeSocketPath: run.layout.runtimeSocket, trace, game, papercut: () => undefined })).unwrap();

	try {
		const sdk = connect(run.layout.socket);
		const seen = await sdk.core.observe({ pixels: true });
		expect(seen.isOk()).toBe(true);

		if (seen.isErr()) throw new Error(seen.error.kind);
		expect(seen.value.frame).toEndWith(":73");
		expect(seen.value.pixels).toMatchObject({ width: 854, height: 480 });
		expect(seen.value.pixels?.rgba).toEqual(new Uint8Array(image.data));
		expect(new Uint8Array(Buffer.from(seen.value.png ?? "", "base64"))).toEqual(new Uint8Array(png));
		expect(queries[0]?.get("size")).toBe("source");
		expect(queries[0]?.has("width")).toBe(false);
		expect(queries[0]?.has("height")).toBe(false);
		const controller = new BridgePort(options);
		expect((await controller.newestFrame()).isOk()).toBe(true);
		expect(queries[1]?.get("width")).toBe("640");
		expect(queries[1]?.get("height")).toBe("360");
		expect(queries[1]?.has("size")).toBe(false);
		await controller.close();
	} finally {
		await broker.stop();
		trace.close();
		run.remove();
		await bridge.stop(true);
	}
});

describe("the closed request set", () => {
	test("a request of any kind outside the closed set is refused as unknown, whatever else it carries", () => {
		hegel.test((tc) => {
			const kind = tc.draw(gs.text()).concat("!");
			const parsed = parseSandboxRequest(JSON.stringify({ ...drawFields(tc), id: "1", kind }));

			expect(SANDBOX_KINDS.includes(kind)).toBe(false);
			expect(parsed.isErr() && parsed.error.code).toBe("unknown-kind");
		});
	});

	test("an extra property on any kind is refused, and the refusal points at it", () => {
		hegel.test((tc) => {
			const kind = tc.draw(gs.sampledFrom([...SANDBOX_KINDS]));
			const extra = tc.draw(gs.sampledFrom(["cmd", "argv", "image", "spawn", "position", "facing"]));
			const parsed = parseSandboxRequest(JSON.stringify({ id: "1", kind, [extra]: "x" }));

			expect(parsed.isErr() && parsed.error.code).toBe("bad-request");
		});
	});

	test("a move out of bounds is refused at the field that is out of bounds", () => {
		const refusal = (fields: { durationMs?: number; strafe?: number }) => {
			const parsed = parseSandboxRequest(JSON.stringify({ id: "m", kind: "move", forward: 1, strafe: 0, durationMs: 100, ...fields }));

			return parsed.isErr() ? { code: parsed.error.code, field: parsed.error.field } : null;
		};

		expect(refusal({ durationMs: 0 })).toEqual({ code: "bad-request", field: "/durationMs" });
		expect(refusal({ durationMs: 30_001 })).toEqual({ code: "bad-request", field: "/durationMs" });
		expect(refusal({ strafe: 2 })).toEqual({ code: "bad-request", field: "/strafe" });
		expect(refusal({ durationMs: undefined })).toEqual({ code: "bad-request", field: "/durationMs" });
	});
});

describe("the broker's sockets", () => {
	test("a long line is refused and the connection closed; a bad line does not stop the next", async () => {
		const run = await simRun();
		const program = rawConnection(run.layout.socket);

		expect(await program.send({ id: "x", kind: "ping", pad: "x" })).toMatchObject({ ok: false, error: { code: "bad-request", field: "/pad" } });
		program.socket.write("not json\n");
		expect(await program.send({ id: "y", kind: "ping" })).toMatchObject({ ok: true });
		await program.send({ id: "h", kind: "hello" });
		program.socket.write(`${"x".repeat(70_000)}\n`);
		await program.closed;
		const refusals = run.lines().filter((line) => line.status === "refused" && line.attrs.code === "too-large");

		expect(refusals).toHaveLength(1);
		expect(refusals[0]?.parent).not.toBeNull();
		expect(readFileSync(run.layout.trace, "utf8")).not.toContain("x".repeat(100));
		await run.stop();
	});

	test("an SDK request too large for the broker gets the broker's too-large refusal, not client-gone", async () => {
		const run = await simRun();

		try {
			const sdk = connect(run.layout.socket);

			expect(await sdk.core.send({ kind: "say", text: "x".repeat(70_000) })).toMatchObject({ status: "error", error: { code: "too-large" } });
			expect(await sdk.core.send({ kind: "say", text: "after" })).toMatchObject({ status: "error", error: { code: "client-gone" } });
		} finally {
			await run.stop();
		}
	});

	test("a socket directory open to group or others is refused", async () => {
		const run = tempRun("broker-open-");
		const open = join(run.root, "open");

		mkdirSync(open);
		chmodSync(open, 0o755);
		const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
		const game = new Game(new GameSim({ clock: systemClock, world: new World() }), systemClock);
		const started = await startBroker({ run: "r", socketPath: join(open, "broker.sock"), runtimeSocketPath: run.layout.runtimeSocket, trace, game, papercut: () => undefined });

		expect(started.isErr()).toBe(true);
		trace.close();
		run.remove();
	});
});

describe("per-run log quotas", () => {
	test("logs share a record cap across executions without blocking other requests, and the runtime's trace lines never count against it", async () => {
		const run = await simRun();
		const first = rawConnection(run.layout.socket);
		const second = rawConnection(run.layout.socket);
		const runtime = rawConnection(run.layout.runtimeSocket);
		const line = { execution: null, span: "submitted", parent: null, kind: "tool-call", name: "submitted", start: "t", end: "t", status: "ok", attrs: {} };

		try {
			for (const connection of [first, second]) expect(await connection.send({ id: "hello", kind: "hello" })).toMatchObject({ ok: true });

			for (let batch = 0; batch < LOG_LIMITS.logRecords / 100; batch += 1) {
				const answers = await Promise.all([
					runtime.send({ id: `span${batch}`, kind: "trace.write", line }),
					...Array.from({ length: 100 }, (_, offset) => (offset % 2 === 0 ? first : second).send({ id: `record${batch * 100 + offset}`, kind: "log", event: "quota.record" })),
				]);

				expect(answers.every((answer) => answer.ok)).toBe(true);
			}

			expect(await first.send({ id: "over-log", kind: "log", event: "quota.over" })).toMatchObject({ ok: false, error: { code: "quota" } });
			expect(await runtime.send({ id: "over-span", kind: "trace.write", line })).toMatchObject({ ok: true });
			expect(await second.send({ id: "ping", kind: "ping" })).toMatchObject({ ok: true });
			expect(run.lines().filter((entry) => entry.kind === "log")).toHaveLength(LOG_LIMITS.logRecords);
			expect(run.lines().filter((entry) => entry.kind === "tool-call")).toHaveLength(LOG_LIMITS.logRecords / 100 + 1);
			expect(
				run
					.lines()
					.filter((entry) => entry.status === "refused")
					.map((entry) => entry.attrs.code),
			).toEqual(["quota"]);
		} finally {
			for (const connection of [first, second, runtime]) connection.socket.destroy();
			await run.stop();
		}

		const fresh = await simRun();
		const connection = rawConnection(fresh.layout.socket);

		try {
			await connection.send({ id: "hello", kind: "hello" });
			expect(await connection.send({ id: "log", kind: "log", event: "fresh.run" })).toMatchObject({ ok: true });
		} finally {
			connection.socket.destroy();
			await fresh.stop();
		}
	}, 30_000);

	test("log text is capped at 50 MB of UTF-8 JSON, accepts the exact boundary and never stores refused content", async () => {
		const run = await simRun();
		const connection = rawConnection(run.layout.socket);
		const event = "quota.bytes";
		const fields = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`f${index}`, "界".repeat(4096)]));
		const bytes = Buffer.byteLength(JSON.stringify({ level: "info", event, fields }), "utf8");
		const count = Math.floor(50_000_000 / bytes);

		try {
			await connection.send({ id: "hello", kind: "hello" });

			for (let index = 0; index < count; index += 1) expect(await connection.send({ id: `bytes${index}`, kind: "log", event, fields })).toMatchObject({ ok: true });
			expect(await connection.send({ id: "too-much", kind: "log", event, fields })).toMatchObject({ ok: false, error: { code: "quota" } });

			const remaining = 50_000_000 - count * bytes;
			const tail: Record<string, string> = {};

			while (Buffer.byteLength(JSON.stringify({ level: "info", event, fields: tail }), "utf8") < remaining) {
				const key = `f${Object.keys(tail).length}`;

				tail[key] = "";
				const available = remaining - Buffer.byteLength(JSON.stringify({ level: "info", event, fields: tail }), "utf8");

				tail[key] = "x".repeat(Math.min(4096, available));
			}

			expect(Buffer.byteLength(JSON.stringify({ level: "info", event, fields: tail }), "utf8")).toBe(remaining);
			expect(await connection.send({ id: "exact", kind: "log", event, fields: tail })).toMatchObject({ ok: true });
			expect(await connection.send({ id: "past", kind: "log", event: "must.not.persist", fields: { text: "refused-secret-marker" } })).toMatchObject({ ok: false, error: { code: "quota" } });
			const recorded = readFileSync(run.layout.trace, "utf8");

			expect(recorded).not.toContain("refused-secret-marker");
			expect(recorded.split('"kind":"log"').length - 1).toBe(count + 1);
		} finally {
			connection.socket.destroy();
			await run.stop();
		}
	}, 30_000);
});

describe("the trace file", () => {
	test("a symlink at the trace path is refused, and what it points to is left alone", () => {
		const run = tempRun("trace-");
		const target = join(run.root, "target");

		writeFileSync(target, "kept\n");
		symlinkSync(target, run.layout.trace);
		expect(openTraceFile(run.layout.trace, run.layout.workspace).isErr()).toBe(true);
		expect(readFileSync(target, "utf8")).toBe("kept\n");
		run.remove();
	});

	test("lines go to the file that was opened, even if the path is later replaced by a symlink", () => {
		const run = tempRun("trace-");
		const target = join(run.root, "target");
		const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
		const line = { run: "r", execution: null, span: "s", parent: null, kind: "event", name: "n", start: "t", end: null, status: "ok", attrs: {} } as const;

		trace.write(line);
		rmSync(run.layout.trace);
		writeFileSync(target, "kept\n");
		symlinkSync(target, run.layout.trace);
		trace.write(line);
		trace.close();
		expect(readFileSync(target, "utf8")).toBe("kept\n");
		run.remove();
	});

	test("a trace path inside the workspace is refused, however the path reaches it", () => {
		const run = tempRun("trace-");
		const { workspace } = run.layout;
		const elsewhere = join(run.root, "elsewhere");

		mkdirSync(join(workspace, "sub"));
		mkdirSync(elsewhere);
		symlinkSync(workspace, join(elsewhere, "into-workspace"));

		for (const path of [join(workspace, "trace.jsonl"), join(workspace, "sub", "trace.jsonl"), join(workspace, "sub", "..", "trace.jsonl"), join(elsewhere, "into-workspace", "trace.jsonl")]) {
			expect(openTraceFile(path, workspace).isErr()).toBe(true);
		}

		expect(() => statSync(join(workspace, "trace.jsonl"))).toThrow();
		expect(openTraceFile(join(elsewhere, "trace.jsonl"), workspace).isOk()).toBe(true);
		run.remove();
	});
});

describe("a busy frame encoder", () => {
	const png = (() => {
		const image = new PNG({ width: 64, height: 36 });

		image.data.fill(127);

		return PNG.sync.write(image);
	})();

	/** A bridge whose `/frame` answers `429 Encoder busy` while `busy()` says so, and a frame otherwise. */
	const withBridge = async (busy: (asked: number) => boolean, check: (run: ReturnType<typeof tempRun>, asked: () => number) => Promise<void>): Promise<void> => {
		const frozen = new Date();

		let asked = 0;

		const bridge = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) => {
				const url = new URL(request.url);

				if (url.pathname === "/control/status") return Response.json({ boot: "mod-boot", nowMs: Date.now() });

				if (url.pathname !== "/frame") return new Response("", { status: 404 });
				asked++;

				if (busy(asked)) return Response.json({ error: "Encoder busy" }, { status: 429 });

				return new Response(png, { headers: { "X-Frame-Id": "73", "X-Captured-At-Ms": String(Date.now()), "X-Age-Ms": "0" } });
			},
		});

		const run = tempRun("encoder-busy-");
		const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
		const game = new Game(programmingBridgePort({ baseUrl: bridge.url.toString().replace(/\/$/, ""), token: "test", clock: systemClock }), systemClock);

		const broker = (
			await startBroker({ run: "encoder-busy", socketPath: run.layout.socket, runtimeSocketPath: run.layout.runtimeSocket, trace, game, papercut: () => undefined, now: () => frozen })
		).unwrap();

		try {
			await check(run, () => asked);
		} finally {
			await broker.stop();
			trace.close();
			run.remove();
			await bridge.stop(true);
		}
	};

	test("an observe that finds the encoders taken waits for one and returns the frame", async () => {
		await withBridge(
			(asked) => asked <= 3,
			async (run, asked) => {
				const seen = await connect(run.layout.socket).core.observe();

				expect(seen.isOk()).toBe(true);
				expect(asked()).toBe(4);
			},
		);
	});

	test("an observe whose encoders stay taken for the whole wait is busy, not client-gone, and its refusals do not count toward the refusal limit", async () => {
		await withBridge(
			() => true,
			async (run) => {
				const connection = await rawExecution(run.layout.socket);
				const observe = (id: string) => connection.send({ id, kind: "observe" });
				const first = await Promise.all(Array.from({ length: 33 }, (_, i) => observe(`busy-${i}`)));

				for (const answer of first) expect(answer).toMatchObject({ ok: false, error: { code: "busy" } });
				expect(await connection.send({ id: "later", kind: "ping" })).toMatchObject({ ok: true });
				connection.socket.end();
			},
		);
	});
});
