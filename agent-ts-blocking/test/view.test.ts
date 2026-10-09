import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { Message } from "@earendil-works/pi-ai";
import { episodeView } from "../src/view.ts";

type Step = { control: string; amount: number | null; reason: string; dropped: boolean; error: string | null };

const png = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" });
const first: Message = { role: "user", content: [{ type: "text", text: "find the tower" }, png("f0")], timestamp: 0 };

const result = (step: Step, i: number): Message => ({
	role: "toolResult",
	toolCallId: `c${i}`,
	toolName: "act",
	content: [{ type: "text", text: "Executed." }, png(`f${i + 1}`)],
	details: { kind: "step", step: i + 1, atMs: 0, frameId: i, frameAgeMs: 0, latencyMs: 0, nextFrameId: i + 1, ...step },
	isError: step.error !== null,
	timestamp: i,
});

const stepArb: fc.Arbitrary<Step> = fc.record({
	control: fc.constantFrom("forward", "turn_left", "stop", "strafe_right"),
	amount: fc.constantFrom(250, 500, null),
	reason: fc.string({ maxLength: 30 }),
	dropped: fc.boolean(),
	error: fc.constantFrom(null, null, "timeout: TimeoutError"),
});

describe("episodeView", () => {
	test("memory is the last five steps that ran, in order, and the frame is the newest", () => {
		fc.assert(
			fc.property(fc.array(stepArb, { maxLength: 25 }), (steps) => {
				const view = episodeView([first, ...steps.map(result)]);
				const ran = steps.filter((s) => !s.dropped && s.error === null).map(({ control, amount, reason }) => ({ control, amount, reason }));
				expect<unknown>(view.memory).toEqual(ran.slice(-5));
				expect(view.frame.data).toBe(`f${steps.length}`);
				expect(view.objective).toBe("find the tower");
			}),
		);
	});

	test("a transcript without a frame is an error, not a blind request", () => {
		expect(() => episodeView([{ role: "user", content: "hi", timestamp: 0 }])).toThrow("no frame");
	});
});
