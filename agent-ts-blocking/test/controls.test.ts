import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { JsonObject } from "@earendil-works/pi-durable";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { type ActArgs, ActParams, CONTROLS, inputBody, parseAct, PULSE_MS, pulseMs, TURN_DEG } from "../src/controls.ts";

const act = (args: Partial<ActArgs> & { control: ActArgs["control"] }): ActArgs => ({ reason: "because", ...args });

describe("parseAct", () => {
	test("a held key needs one of the three pulses", () => {
		expect(parseAct(act({ control: "forward", duration_ms: 500 }))).toEqual({
			ok: true,
			action: { control: "forward", amount: 500, reason: "because" },
		});
		const missing = parseAct(act({ control: "forward" }));
		expect(missing.ok).toBe(false);
		expect(missing.action.control).toBe("stop");
	});

	test("a turn needs one of the three angles", () => {
		expect(parseAct(act({ control: "turn_left", turn_deg: 45 })).ok).toBe(true);
		const wrongField = parseAct(act({ control: "turn_right", duration_ms: 500 }));
		expect(wrongField.ok).toBe(false);
	});

	test("controls without an amount ignore stray amounts", () => {
		expect(parseAct(act({ control: "respawn", duration_ms: 250 }))).toEqual({
			ok: true,
			action: { control: "respawn", amount: null, reason: "because" },
		});
	});

	test("a long reason is cut to 200 characters", () => {
		const parsed = parseAct(act({ control: "stop", reason: "x".repeat(500) }));
		expect(parsed.action.reason).toHaveLength(200);
	});

	test("any control with any amounts parses to a bounded action", () => {
		const amounts = fc.option(fc.constantFrom(...PULSE_MS), { nil: undefined });
		const angles = fc.option(fc.constantFrom(...TURN_DEG), { nil: undefined });
		fc.assert(
			fc.property(fc.constantFrom(...CONTROLS), amounts, angles, (control, duration_ms, turn_deg) => {
				const { action } = parseAct(act({ control, duration_ms, turn_deg }));
				if (action.amount === null) return true;
				const allowed: readonly number[] = action.control.startsWith("turn_") ? TURN_DEG : PULSE_MS;
				return allowed.includes(action.amount);
			}),
		);
	});
});

describe("inputBody", () => {
	test("a pulse holds its keys with hold_ms and releases everything first", () => {
		expect(inputBody({ control: "jump_forward", amount: 250, reason: "" })).toEqual({
			release_all: true,
			hold: ["forward", "jump"],
			hold_ms: 250,
		});
	});

	test("turns are signed yaw", () => {
		expect(inputBody({ control: "turn_left", amount: 45, reason: "" }).look).toEqual({ yaw_deg: -45 });
		expect(inputBody({ control: "turn_right", amount: 90, reason: "" }).look).toEqual({ yaw_deg: 90 });
	});

	test("taps and stop", () => {
		expect(inputBody({ control: "close_menu", amount: null, reason: "" }).tap).toEqual(["close_screen"]);
		expect(inputBody({ control: "respawn", amount: null, reason: "" }).tap).toEqual(["respawn"]);
		expect(inputBody({ control: "stop", amount: null, reason: "" })).toEqual({ release_all: true });
	});

	test("every action releases first and keeps hold_ms inside the bridge limit", () => {
		fc.assert(
			fc.property(fc.constantFrom(...CONTROLS), fc.constantFrom(...PULSE_MS), fc.constantFrom(...TURN_DEG), (control, duration_ms, turn_deg) => {
				const { action } = parseAct(act({ control, duration_ms, turn_deg }));
				const body = inputBody(action);
				const holdOk = body.hold_ms === undefined || (body.hold_ms >= 1 && body.hold_ms <= 5000);
				return body.release_all === true && holdOk && pulseMs(action) <= 1000;
			}),
		);
	});
});

describe("act tool schema", () => {
	const tool = { name: "act", description: "", parameters: ActParams };
	const call = (args: unknown) => () => validateToolArguments(tool, { type: "toolCall", id: "1", name: "act", arguments: args as JsonObject });

	test("accepts the fixed amounts", () => {
		expect(call({ control: "forward", duration_ms: 1000, reason: "go" })).not.toThrow();
		expect(call({ control: "turn_left", turn_deg: 15, reason: "look" })).not.toThrow();
		expect(call({ control: "stop", reason: "wait" })).not.toThrow();
	});

	test("rejects amounts outside the fixed set, unknown controls and a missing reason", () => {
		expect(call({ control: "forward", duration_ms: 300, reason: "go" })).toThrow();
		expect(call({ control: "turn_left", turn_deg: 30, reason: "look" })).toThrow();
		expect(call({ control: "fly", reason: "up" })).toThrow();
		expect(call({ control: "stop" })).toThrow();
	});
});
