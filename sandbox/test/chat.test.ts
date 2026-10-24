import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { chatIntake, isAhead, parseChatRead } from "../src/bridge/chat.ts";
import { bootId } from "../src/bridge/ids.ts";
import { SimChat } from "./sim/sim-chat.ts";

const MOD_BOOT = bootId("mod-1");

describe("reading chat from the mod", () => {
	test("a run's first read takes no arrival, only marks where it starts; a new boot or dropped arrivals are a gap that jumps the cursor", () => {
		const mod = new SimChat({ salt: "u", capacity: 3 });

		for (let i = 1; i <= 5; i++) mod.arrive("alex", `m${i}`);

		const first = chatIntake(null, mod.read(0));
		expect(first).toEqual({ sync: { kind: "chat-start", boot: mod.boot, after: 5 }, arrivals: [] });
		const cursor = { boot: mod.boot, seq: 1 };
		const dropped = chatIntake(cursor, mod.read(1));
		expect(dropped.sync).toEqual({ kind: "chat-gap", boot: mod.boot, after: 2, lost: 1 });
		expect(dropped.arrivals.map((a) => a.seq)).toEqual([3, 4, 5]);
		expect(chatIntake({ boot: mod.boot, seq: 2 }, mod.read(2)).sync).toBeNull();
		mod.reboot();
		mod.arrive("alex", "after the restart");
		const rebooted = chatIntake(cursor, mod.read(0));
		expect(rebooted.sync).toEqual({ kind: "chat-gap", boot: mod.boot, after: 0, lost: null });
		expect(rebooted.arrivals.map((a): unknown[] => [a.seq, a.text])).toEqual([[1, "after the restart"]]);
	});

	test("a position is ahead of the cursor in a new boot or at a later number in the same one", () => {
		hegel.test((tc) => {
			const seq = tc.draw(gs.integers({ minValue: 0, maxValue: 50 }));
			const at = tc.draw(gs.integers({ minValue: 0, maxValue: 50 }));
			expect(isAhead({ boot: MOD_BOOT, seq }, MOD_BOOT, at)).toBe(at > seq);
			expect(isAhead({ boot: MOD_BOOT, seq }, bootId("other"), at)).toBe(true);
			expect(isAhead(null, MOD_BOOT, at)).toBe(true);
		});
	});
});

describe("the mod's answer", () => {
	const read = { boot: "mod-1", oldest: 1, newest: 2, events: [{ seq: 1, sender: "alex", own: false, text: "hi" }, { seq: 2, sender: null, own: true, text: "hi" }] };

	test("a well-formed answer parses, keeping the null sender, the own flag and two identical texts as two events", () => {
		const parsed = parseChatRead(read).unwrap("read");
		expect(parsed.events.map((e): unknown[] => [e.seq, e.sender, e.own, e.text])).toEqual([
			[1, "alex", false, "hi"],
			[2, null, true, "hi"],
		]);
	});

	test("an answer with a missing field, a wrong type, a zero number or an extra key is refused", () => {
		for (const bad of [{ ...read, boot: undefined }, { ...read, oldest: 0 }, { ...read, events: [{ seq: 1, sender: 3, own: false, text: "x" }] }, { ...read, extra: 1 }, { ...read, events: [{ seq: 1, sender: null, own: false }] }]) {
			// SAFETY: the test builds malformed bodies on purpose; parseChatRead takes JSON data.
			expect(parseChatRead(JSON.parse(JSON.stringify(bad))).isErr()).toBe(true);
		}
	});
});
