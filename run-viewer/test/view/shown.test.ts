import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { shownAt } from "../../src/view/shown.ts";
import type { MomentOf } from "../../src/view/steps.ts";
import type { Run } from "../../src/wire.ts";

type Look = MomentOf<"look">;

const START = 1_800_000_000_000;

const look = (at: number, image: string): Look => ({ kind: "look", at, image, via: "llm.generate", label: "", call: null });

const run = (moments: Run["moments"]): Run => ({
	id: "r",
	startedAt: START,
	endedAt: null,
	status: "finished",
	objective: null,
	model: null,
	set: null,
	frameSize: null,
	segment: null,
	nextSegment: null,
	evaluator: null,
	latency: {},
	resources: [],
	moments,
});

test("of several looks at one time, the frame shows the one picked, and the last when none is picked", () => {
	hegel.test((tc) => {
		const count = tc.draw(gs.integers({ minValue: 1, maxValue: 5 })),
			at = START + 1_000;

		const looks = Array.from({ length: count }, (_, i) => look(at, `image-${i}`));
		const picked = tc.draw(gs.integers({ minValue: 0, maxValue: count - 1 }));
		const r = run([look(START, "before"), ...looks, look(at + 500, "after")]);

		expect(shownAt(r, ["look"], at, `image-${picked}`)).toBe(looks[picked] ?? null);
		expect(shownAt(r, ["look", "frame"], at, null)).toBe(looks.at(-1) ?? null);
		expect(shownAt(r, ["look"], at + 500, `image-${picked}`)?.image).toBe("after");
	});
});
