import { expect, spyOn, test } from "bun:test";
import { Result } from "better-result";
import { systemClock } from "../src/bridge/clock.ts";
import type { ChatRead } from "../src/bridge/chat.ts";
import { bootId, text } from "../src/bridge/ids.ts";
import type { PortResult } from "../src/bridge/port.ts";
import { EventStream } from "../src/events.ts";
import type { GameEvent } from "../../mcsdk/src/public-events.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { waitUntil } from "./broker-support.ts";

/** A simulator whose chat reads are answered, in order, by `reads`; past the last, by the last. */
class ScriptedChat extends GameSim {
	calls = 0;

	constructor(private readonly reads: readonly ((after: number) => PortResult<ChatRead>)[]) {
		super({ clock: systemClock, world: new World() });
	}

	override readChat(after: number): PortResult<ChatRead> {
		const read = this.reads[Math.min(this.calls++, this.reads.length - 1)];

		if (read === undefined) throw new Error("no chat read");

		return read(after);
	}
}

const chatOf = (boot: string, newest: number): ChatRead => ({
	boot: bootId(boot),
	oldest: 1,
	newest,
	events: Array.from({ length: newest }, (_, index) => ({ boot: bootId(boot), seq: index + 1, sender: null, own: false, text: text("hello", 100) })),
});

test("chat read again after a reboot that answers once the stream stopped adds nothing to the journal", async () => {
	let answer: (read: ChatRead) => void = () => undefined;
	const again = new Promise<ChatRead>((resolve) => (answer = resolve));
	const port = new ScriptedChat([async () => Result.ok(chatOf("first", 0)), async () => Result.ok(chatOf("second", 2)), async () => Result.ok(await again)]);
	const stream = new EventStream(port);

	await stream.start();
	const cursor = stream.cursor;

	await waitUntil(() => port.calls === 3);
	stream.stop();
	answer(chatOf("second", 2));
	await Bun.sleep(50);
	expect(stream.cursor).toBe(cursor);
});

test("a poll that throws is reported and the next poll still runs", async () => {
	const errors = spyOn(console, "error").mockImplementation(() => undefined);
	const port = new ScriptedChat([async () => Result.ok(chatOf("first", 0)), () => Promise.reject(new Error("bridge broke")), async () => Result.ok(chatOf("first", 1))]);
	const journal: GameEvent[] = [];
	const stream = new EventStream(port, (event) => journal.push(event));

	try {
		await stream.start();
		await waitUntil(() => journal.some((event) => event.kind === "server"));
		expect(errors.mock.calls.flat().join(" ")).toContain("bridge broke");
	} finally {
		stream.stop();
		errors.mockRestore();
	}
});
