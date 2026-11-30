import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "better-result";
import { createEvents } from "../../mcsdk/src/events.ts";
import type { GameEvent } from "../../mcsdk/src/public-events.ts";

/** An events journal that answers reads like the broker's: the head for a null cursor, else what came after the cursor, a little late. */
const journal = () => {
	const events: GameEvent[] = [];
	let reads = 0;

	const call = async (request: { cursor: number | null }) => {
		reads += 1;

		if (request.cursor === null) return Result.ok({ cursor: events.length, events: [] });
		await Bun.sleep(20);

		return Result.ok({ cursor: events.length, events: events.filter((event) => event.seq > (request.cursor ?? 0)) });
	};

	return {
		events: createEvents((request) => call(request)),
		reads: () => reads,
		chat: (text: string): void => {
			events.push({ kind: "chat", sender: "Alex", own: false, text, seq: events.length + 1, time: "2026-11-22T12:00:00.000Z" });
		},
	};
};

test("signal aborts when an event of the kinds arrives, with that event as the reason, and not before", async () => {
	const { events, chat } = journal();
	const signal = events.signal(["chat"]);

	await Bun.sleep(80);
	expect(signal.aborted).toBe(false);
	chat("hello");
	await Bun.sleep(150);
	expect(signal.aborted).toBe(true);
	expect(signal.reason).toMatchObject({ kind: "chat", text: "hello", seq: 1 });
});

test("a predicate picks the events that abort it, and an event of another kind does not", async () => {
	const { events, chat } = journal();
	const signal = events.signal(["chat"], (event) => event.text === "stop");
	const whispers = events.signal(["whisper"]);

	await Bun.sleep(60);
	chat("keep going");
	await Bun.sleep(150);
	expect(signal.aborted).toBe(false);
	chat("stop");
	await Bun.sleep(150);
	expect(signal.aborted).toBe(true);
	expect(signal.reason).toMatchObject({ text: "stop" });
	expect(whispers.aborted).toBe(false);
});

test("it composes: AbortSignal.any follows it, and a signal made before an event misses events from before it", async () => {
	const { events, chat } = journal();

	chat("old");
	const stop = events.signal(["chat"]);
	const both = AbortSignal.any([stop, AbortSignal.timeout(60_000)]);

	await Bun.sleep(100);
	expect(both.aborted).toBe(false);
	chat("new");
	await Bun.sleep(150);
	expect(both.aborted).toBe(true);
	expect(both.reason).toMatchObject({ text: "new" });
});

test("a predicate that throws aborts the signal with what it threw", async () => {
	const { events, chat } = journal();

	const signal = events.signal(["chat"], () => {
		throw new Error("bad predicate");
	});

	await Bun.sleep(60);
	chat("hello");
	await Bun.sleep(150);
	expect(signal.aborted).toBe(true);
	expect(signal.reason).toMatchObject({ message: "bad predicate" });
});

test("it stops reading the events once it is aborted", async () => {
	const { events, chat, reads } = journal();
	const signal = events.signal(["chat"]);

	await Bun.sleep(60);
	chat("hello");
	await Bun.sleep(150);
	expect(signal.aborted).toBe(true);
	const settled = reads();

	await Bun.sleep(300);
	expect(reads()).toBe(settled);
});

test("a signal that nothing but AbortSignal.any refers to keeps listening through a collection", async () => {
	const { events, chat } = journal();
	const held = events.signal(["chat"], (event) => event.text === "held");
	const composed = AbortSignal.any([events.signal(["chat"], (event) => event.text === "composed"), AbortSignal.timeout(60_000)]);

	for (let attempt = 0; attempt < 5; attempt++) {
		Bun.gc(true);
		await Bun.sleep(60);
	}

	chat("composed");
	chat("held");
	await Bun.sleep(200);
	expect(held.aborted).toBe(true);
	expect(composed.aborted).toBe(true);
});

test("at most 32 signals listen at once: the one made after them ends the oldest, which never aborts", async () => {
	const { events, chat } = journal();
	const signals = Array.from({ length: 33 }, () => events.signal(["chat"]));

	await Bun.sleep(100);
	chat("hello");
	await Bun.sleep(200);
	expect(signals[0]?.aborted).toBe(false);
	expect(signals.slice(1).every((signal) => signal.aborted)).toBe(true);
});

test("a signal that has not aborted does not keep the program running", async () => {
	const dir = mkdtempSync(join(tmpdir(), "signal-"));
	const socket = join(dir, "broker.sock");

	const broker = createServer((connection) => {
		connection.setEncoding("utf8");
		connection.on("data", (chunk: string) => {
			for (const line of chunk.split("\n").filter((l) => l !== "")) {
				const request = JSON.parse(line);

				if (request.kind === "hello") connection.write(`${JSON.stringify({ id: request.id, ok: true, result: {} })}\n`);

				if (request.kind === "events.read" && request.cursor === null) connection.write(`${JSON.stringify({ id: request.id, ok: true, result: { cursor: 0, events: [] } })}\n`);
			}
		});
	});

	await new Promise<void>((listening) => broker.listen(socket, listening));
	const program = join(dir, "program.ts");

	writeFileSync(
		program,
		`import { connect } from ${JSON.stringify(join(import.meta.dir, "../../mcsdk/src/client.ts"))};\nconst sdk = connect(${JSON.stringify(socket)});\nconst signal = sdk.core.events.signal(["chat"]);\nawait Bun.sleep(300);\nconsole.log("aborted", signal.aborted);\n`,
	);

	try {
		const child = Bun.spawn([process.execPath, program], { stdout: "pipe", stderr: "pipe" });
		const exited = await Promise.race([child.exited, Bun.sleep(8000).then(() => "hung" as const)]);

		if (exited === "hung") child.kill();
		expect(exited).toBe(0);
		expect(await new Response(child.stdout).text()).toBe("aborted false\n");
	} finally {
		broker.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
