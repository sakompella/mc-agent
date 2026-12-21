import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { bindRunEnds } from "../src/run-ends.ts";

test("a signal or an unhandled rejection that comes before the run started ends it once it has; a stop wins over a finish", () => {
	const process = new EventEmitter();
	const started = bindRunEnds(process, ["SIGUSR1", "SIGINT", "SIGTERM"]);
	const ends: string[] = [];

	process.emit("SIGUSR1");
	process.emit("SIGTERM");
	expect(ends).toEqual([]);
	started({ finish: () => void ends.push("finish"), stop: () => void ends.push("stop") });
	expect(ends).toEqual(["stop"]);
	process.emit("unhandledRejection", new Error("a background promise failed"));
	process.emit("unhandledRejection", null);
	process.emit("SIGUSR1");
	expect(ends).toEqual(["stop", "stop", "stop", "finish"]);
});
