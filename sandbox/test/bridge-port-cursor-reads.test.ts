import { describe, expect, test } from "bun:test";
import { type ChatSendId, chatSendId } from "../src/bridge/ids.ts";
import { FakeBridge, portOf } from "./fake-bridge.ts";

describe("subtitles over the current bridge", () => {
	test("a run without the read never asks the mod and has none; with it, a read gives the changes after the cursor with their cues and says where the buffer starts", async () => {
		const bridge = new FakeBridge();
		bridge.captions.draw([{ text: "Zombie groans", cue: "left" }]);
		expect((await portOf(bridge).readSubtitles(0)).unwrap("off")).toBeNull();
		expect(bridge.paths).not.toContain("/subtitles");
		const port = portOf(bridge, { subtitles: true });

		for (let i = 1; i <= 6; i++) bridge.captions.draw([{ text: "Water flows", cue: i % 2 === 0 ? "right" : undefined }]);
		const read = (await port.readSubtitles(3)).unwrap("read");
		expect(read).toMatchObject({ boot: bridge.captions.boot, oldest: 3, newest: 7 });
		expect(read?.events.map(({ seq, rows }) => [seq, rows[0]?.cue])).toEqual([
			[4, undefined],
			[5, "right"],
			[6, undefined],
			[7, "right"],
		]);
		bridge.stop();
	});

	test("an answer with an extra key or a row past the bound is an error", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge, { subtitles: true });
		bridge.captions.draw(Array.from({ length: 9 }, (_, i) => ({ text: `row ${i}` })));
		expect((await port.readSubtitles(0)).isErr()).toBe(true);
		bridge.stop();
	});
});

describe("game events over the current bridge", () => {
	test("a read gives the events after the cursor with their fields, and says where the buffer starts", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);

		bridge.modEvents.happen({ kind: "hurt", cause: "melee", amount: 3, attacker: { kind: "zombie", blocks: 2, side: "ahead" } });
		bridge.modEvents.happen({ kind: "hurt", cause: "fall", amount: 4 });
		bridge.modEvents.happen({ kind: "whisper", from: "Alex", to: "lamo_a", text: "hi", own: false });
		bridge.modEvents.happen({ kind: "disconnected", reason: "Timed out", rejoining: true });
		bridge.modEvents.happen({ kind: "reconnected", attempts: 2 });
		const read = (await port.readGameEvents(1)).unwrap("read");

		expect(read).toMatchObject({ boot: bridge.modEvents.boot, oldest: 1, newest: 5 });
		expect(read.events.map(({ seq, event }) => [seq, event.kind])).toEqual([
			[2, "hurt"],
			[3, "whisper"],
			[4, "disconnected"],
			[5, "reconnected"],
		]);
		expect(read.events[0]?.event).toEqual({ kind: "hurt", cause: "fall", amount: 4 });
		bridge.stop();
	});

	test("an event with an unknown cause or an extra key is an error", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);

		// @ts-expect-error a cause the mod does not have
		bridge.modEvents.happen({ kind: "hurt", cause: "boredom", amount: 1 });
		expect((await port.readGameEvents(0)).isErr()).toBe(true);
		bridge.stop();
	});
});

describe("chat over the current bridge", () => {
	const send = (n: number): ChatSendId => chatSendId(`say-${n}`);

	test("a read returns the held arrivals after the cursor, oldest first, with the boot and where the buffer starts; reading removes nothing", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);
		bridge.chat.arrive("alex", "hello");
		bridge.chat.arrive(null, "alex was slain by a zombie");
		bridge.chat.arrive("alex", "hello");
		const all = (await port.readChat(0)).unwrap("read");
		expect(all).toMatchObject({ boot: bridge.chat.boot, oldest: 1, newest: 3 });
		expect(all.events.map((e): unknown[] => [e.seq, e.sender, e.own, e.text])).toEqual([
			[1, "alex", false, "hello"],
			[2, null, false, "alex was slain by a zombie"],
			[3, "alex", false, "hello"],
		]);
		expect((await port.readChat(0)).unwrap("again")).toEqual(all);
		expect((await port.readChat(2)).unwrap("tail").events.map((e) => e.seq)).toEqual([3]);
		expect((await port.readChat(3)).unwrap("none").events).toEqual([]);
		bridge.stop();
	});

	test("a buffer that dropped arrivals says so: its oldest number is past the cursor", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);

		for (let i = 1; i <= 8; i++) bridge.chat.arrive("alex", `m${i}`);
		const read = (await port.readChat(2)).unwrap("read");
		expect(read.oldest).toBe(4);
		expect(read.events.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8]);
		bridge.stop();
	});

	test("a send is said once per id, and a repeat after a lost answer says nothing again and is answered like the first", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);
		bridge.chatMode = "drop-send";
		const lost = await portOf(bridge, {}, 150).sendChat(send(1), "on my way");
		expect(lost.isErr()).toBe(true);
		bridge.chatMode = "ok";
		(await port.sendChat(send(1), "on my way")).unwrap("retry");
		(await port.sendChat(send(2), "on my way")).unwrap("new id");
		expect(bridge.chat.sent.map((m): unknown[] => [m.id, m.text])).toEqual([
			["say-1", "on my way"],
			["say-2", "on my way"],
		]);
		const echoes = (await port.readChat(0)).unwrap("read").events;
		expect(echoes.map((e): unknown[] => [e.own, e.text])).toEqual([
			[true, "on my way"],
			[true, "on my way"],
		]);
		bridge.stop();
	});

	test("a refused read or send, and an answer in the wrong shape, are errors that name the cause and change nothing", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);
		bridge.chatMode = 409;
		expect((await port.sendChat(send(1), "hi")).isErr()).toBe(true);
		expect((await port.readChat(0)).isErr()).toBe(true);
		bridge.chatMode = 500;
		const failed = await port.sendChat(send(1), "hi");
		expect(failed.isErr() && failed.error.message).toContain("500");
		bridge.chatMode = "garbage";
		expect((await port.readChat(0)).isErr()).toBe(true);
		expect((await port.sendChat(send(1), "hi")).isErr()).toBe(true);
		expect(bridge.chat.sent).toEqual([]);
		bridge.stop();
	});
});
