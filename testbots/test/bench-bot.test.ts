import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fc from "fast-check";
import { parseScript, play } from "../src/bench-bot.ts";
import type { RunEvent } from "../src/run-directory.ts";
import { startLocalServer, type LocalServer } from "./local-server.ts";
import { joinAs, leaveAll } from "./support.ts";

let server: LocalServer;

beforeEach(async () => {
	server = await startLocalServer();
});

afterEach(async () => {
	await leaveAll();
	server.close();
});

describe("a bench bot's script", () => {
	test("reads the lines the evaluator writes", () => {
		const raw = JSON.stringify({ lines: [{ at_s: 20, text: "how many cows are in the pen?" }] });
		expect(parseScript(raw).unwrap()).toEqual({ lines: [{ atS: 20, text: "how many cows are in the pen?" }] });
	});

	test("keeps every well-formed line, in order", () => {
		const line = fc.record({ at_s: fc.double({ min: 0, max: 900, noNaN: true }), text: fc.string({ minLength: 1 }) });

		fc.assert(
			fc.property(fc.array(line), (lines) => {
				const parsed = parseScript(JSON.stringify({ lines })).unwrap();

				return parsed.lines.length === lines.length && parsed.lines.every((kept, index) => kept.atS === lines[index]?.at_s && kept.text === lines[index]?.text);
			}),
		);
	});

	test("refuses a line without a time or a text, and anything that is not a script", () => {
		for (const raw of ["", "[]", "{}", '{"lines": [{"text": "hi"}]}', '{"lines": [{"at_s": -1, "text": "hi"}]}', '{"lines": [{"at_s": 1, "text": ""}]}']) {
			expect(parseScript(raw).isErr()).toBe(true);
		}
	});
});

describe("playing a script", () => {
	test("says nothing before go, then each line at its time, and ends at stop", async () => {
		const bot = await joinAs(server, "tb_helper");
		const events: RunEvent[] = [];
		let go = () => {};

		let stop = () => {};

		const started = new Promise<void>((resolve) => (go = resolve));
		const stopped = new Promise<void>((resolve) => (stop = resolve));

		const played = play(
			bot,
			{
				lines: [
					{ atS: 0, text: "over here!" },
					{ atS: 0.3, text: "still here" },
				],
			},
			started,
			stopped,
			(event) => events.push(event),
		);

		await Bun.sleep(200);
		expect(server.chatReceived).toEqual([]);
		go();
		await server.waitFor(() => server.chatReceived.length === 2);
		stop();
		await played;
		expect(server.chatReceived.map((line) => line.message)).toEqual(["over here!", "still here"]);
		expect(events).toEqual([
			{ kind: "chat_sent", text: "over here!" },
			{ kind: "chat_sent", text: "still here" },
		]);
	});

	test("a stop before a line's time leaves it unsaid", async () => {
		const bot = await joinAs(server, "tb_helper");
		const played = play(bot, { lines: [{ atS: 5, text: "too late" }] }, Promise.resolve(), Bun.sleep(100), () => {});

		await played;
		await Bun.sleep(100);
		expect(server.chatReceived).toEqual([]);
	});
});
