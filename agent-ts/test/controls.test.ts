import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { type Action, CONTROLS, inputBody, parseAction, PULSE_MS, pulseMs, TURN_DEG } from "../src/controls.ts";

const json = (fields: Record<string, unknown>) => JSON.stringify(fields);

describe("parseAction, the cases of `ParseAction` in v0.1's agent/tests/test_sonnet.py", () => {
	test("valid replies, with or without a code fence", () => {
		expect(parseAction('{"control":"forward","duration_ms":500,"reason":"go"}')).toEqual({ control: "forward", amount: 500, reason: "go" });
		expect(parseAction('```json\n{"control":"turn_left","turn_deg":45,"reason":"r"}\n```')).toEqual({ control: "turn_left", amount: 45, reason: "r" });
		expect(parseAction('{"control":"done","reason":"at gold"}').control).toBe("done");
	});

	test("anything invalid becomes stop", () => {
		const invalid = [
			"",
			"not json",
			"[]",
			"null",
			'{"control":"fly"}',
			'{"control":"forward"}',
			'{"control":"forward","duration_ms":999}',
			'{"control":"turn_right","turn_deg":10}',
			'{"control":"forward","duration_ms":"500"}',
			'{"reason":"x"}',
			'{"control":["forward"]}',
			'{"control":"constructor"}',
		];
		for (const text of invalid) expect(parseAction(text).control).toBe("stop");
	});

	test("an invalid reply keeps its text in the reason, cut to 200 characters", () => {
		expect(parseAction("not json").reason).toBe("unparsable reply: not json");
		expect(parseAction('{"control":"fly"}').reason).toStartWith("invalid action: ");
		expect(parseAction("x".repeat(500)).reason).toHaveLength(200);
	});

	test("a long reason is cut to 200 characters and a missing one is empty", () => {
		expect(parseAction(json({ control: "stop", reason: "x".repeat(500) })).reason).toHaveLength(200);
		expect(parseAction(json({ control: "stop" })).reason).toBe("");
	});

	test("controls without an amount ignore stray amounts", () => {
		expect(parseAction(json({ control: "respawn", duration_ms: 250 }))).toEqual({ control: "respawn", amount: null, reason: "" });
	});

	test("any control with any amounts parses to a bounded action", () => {
		const amounts = fc.option(fc.constantFrom(...PULSE_MS), { nil: undefined });
		const angles = fc.option(fc.constantFrom(...TURN_DEG), { nil: undefined });
		fc.assert(
			fc.property(fc.constantFrom(...CONTROLS), amounts, angles, (control, duration_ms, turn_deg) => {
				const { amount, control: parsed } = parseAction(json({ control, duration_ms, turn_deg }));
				if (amount === null) return true;
				const allowed: readonly number[] = parsed.startsWith("turn_") ? TURN_DEG : PULSE_MS;
				return allowed.includes(amount);
			}),
		);
	});

	test("arbitrary text never throws", () => {
		fc.assert(fc.property(fc.string(), (text) => parseAction(text).control.length > 0));
	});
});

describe("inputBody", () => {
	const action = (control: Action["control"], amount: number | null): Action => ({ control, amount, reason: "" }) as Action;

	test("a pulse holds its keys with hold_ms and releases everything first", () => {
		expect(inputBody(action("jump_forward", 250))).toEqual({ release_all: true, hold: ["forward", "jump"], hold_ms: 250 });
	});

	test("turns are signed yaw", () => {
		expect(inputBody(action("turn_left", 45)).look).toEqual({ yaw_deg: -45 });
		expect(inputBody(action("turn_right", 90)).look).toEqual({ yaw_deg: 90 });
	});

	test("taps, stop and done", () => {
		expect(inputBody(action("close_menu", null)).tap).toEqual(["close_screen"]);
		expect(inputBody(action("respawn", null)).tap).toEqual(["respawn"]);
		expect(inputBody(action("stop", null))).toEqual({ release_all: true });
		expect(inputBody(action("done", null))).toEqual({ release_all: true });
	});

	test("every parsed action releases first and keeps hold_ms inside the bridge limit", () => {
		fc.assert(
			fc.property(fc.constantFrom(...CONTROLS), fc.constantFrom(...PULSE_MS), fc.constantFrom(...TURN_DEG), (control, duration_ms, turn_deg) => {
				const parsed = parseAction(json({ control, duration_ms, turn_deg }));
				const body = inputBody(parsed);
				const holdOk = body.hold_ms === undefined || (body.hold_ms >= 1 && body.hold_ms <= 5000);
				return body.release_all === true && holdOk && pulseMs(parsed) <= 1000;
			}),
		);
	});
});
