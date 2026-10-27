import { expect, test } from "bun:test";
import { serverEvents } from "../src/telemetry.ts";

test("a server.jsonl keeps each event's own fields, and leaves out a line cut short", () => {
	const text = [
		JSON.stringify({ tick: 1, ms: 1000, player: null, type: "run_start", run: "r" }),
		JSON.stringify({ tick: 2, ms: 1050, player: "lamo", type: "chat", message: "hi" }),
		'{"tick": 3, "ms": 11',
	].join("\n");

	expect(serverEvents(text)).toEqual([
		{ tick: 1, ms: 1000, player: null, type: "run_start", run: "r" },
		{ tick: 2, ms: 1050, player: "lamo", type: "chat", message: "hi" },
	]);
});
