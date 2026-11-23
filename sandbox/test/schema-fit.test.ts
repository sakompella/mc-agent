import { expect, test } from "bun:test";
import { parseSandboxRequest } from "../src/protocol.ts";
import type { Json } from "../src/trace.ts";

const refusedMessage = (request: { readonly [field: string]: Json }): string => {
	const parsed = parseSandboxRequest(JSON.stringify({ id: "r", ...request }));

	if (!parsed.isErr()) throw new Error("the request was accepted");

	return parsed.error.message;
};

test("a move with a boolean for forward is refused with the values forward takes and what it was given", () => {
	expect(refusedMessage({ kind: "move", forward: true, strafe: 0, durationMs: 100 })).toBe("the move request does not fit its schema at /forward: /forward must be -1 | 0 | 1, got true");
	expect(refusedMessage({ kind: "move", forward: 1, strafe: 1.5, durationMs: 100 })).toBe("the move request does not fit its schema at /strafe: /strafe must be -1 | 0 | 1, got 1.5");
});

test("a missing or out of range field says what it must be", () => {
	expect(refusedMessage({ kind: "move", forward: 1, strafe: 0 })).toBe("the move request does not fit its schema at /durationMs: /durationMs is missing; it must be integer from 1 to 30000");
	expect(refusedMessage({ kind: "move", forward: 1, strafe: 0, durationMs: 0 })).toBe("the move request does not fit its schema at /durationMs: /durationMs must be integer from 1 to 30000, got 0");
});

test("a read that is not a helper read lists the ones there are", () => {
	const message = refusedMessage({ kind: "observe", reads: ["crosshair", "camera"] });

	expect(message).toStartWith("the observe request does not fit its schema at /reads/1: /reads/1 must be ");
	expect(message).toContain('"heightGrid" | "crosshair" | "entities" | "visibleSurfaces"');
	expect(message).toEndWith(', got "camera"');
});

test("an interact input of the wrong shape shows the shapes there are, whichever field of it was wrong", () => {
	const message = refusedMessage({ kind: "interact", input: { hold: "attack" } });

	expect(message).toContain("/input must be { click: ");
	expect(message).toContain("} | { hold: ");
	expect(message).toContain("durationMs: integer from 1 to ");
	expect(message).toContain("} | { key: ");
	expect(message).toEndWith('got {"hold":"attack"}');
});

test("a field the request does not have is named, with the fields it has", () => {
	expect(refusedMessage({ kind: "move", forward: 1, strafe: 0, durationMs: 100, speed: 2 })).toBe(
		"the move request does not fit its schema at /speed: /speed is not a field of this request; its fields are forward, strafe, gait, jump, durationMs",
	);
});

test("a long value in the message is cut", () => {
	expect(refusedMessage({ kind: "observe", reads: ["x".repeat(500)] })).toContain(`, got "${"x".repeat(59)}...`);
});
