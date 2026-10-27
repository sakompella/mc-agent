import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { dragPlaces, type Frames } from "../../src/view/coalesce.ts";

/** Frames that run only when the test says so. */
const manualFrames = () => {
	const waiting = new Map<number, () => void>();
	let next = 0;

	const frames: Frames = {
		request: (run) => {
			next += 1;
			waiting.set(next, run);

			return next;
		},
		cancel: (frame) => {
			waiting.delete(frame);
		},
	};

	const runAll = (): void => {
		const due = [...waiting.values()];

		waiting.clear();
		due.forEach((run) => run());
	};

	return { frames, runAll, pending: () => waiting.size };
};

type Action = { readonly kind: "move" | "release"; readonly place: number } | { readonly kind: "frame" };

const action = gs.oneOf<Action>(
	gs.floats({ minValue: 0, maxValue: 1, allowNan: false }).map((place) => ({ kind: "move" as const, place })),
	gs.floats({ minValue: 0, maxValue: 1, allowNan: false }).map((place) => ({ kind: "release" as const, place })),
	gs.just({ kind: "frame" as const }),
);

test("a drag sends at most one place a frame, the latest moved to, and a release sends its own place last with nothing stale after it", () => {
	hegel.test((tc) => {
		const { frames, runAll, pending } = manualFrames();
		const sent: Array<number> = [];
		const places = dragPlaces(frames, (place: number) => sent.push(place));
		let latest: number | undefined;

		for (const step of tc.draw(gs.arrays(action, { maxSize: 40 }))) {
			const before = sent.length;

			if (step.kind === "move") {
				places.move(step.place);
				latest = step.place;
				expect(sent.length).toBe(before);
			} else if (step.kind === "release") {
				places.release(step.place);
				latest = undefined;
				expect(sent.slice(before)).toEqual([step.place]);
			} else {
				runAll();
				expect(sent.slice(before)).toEqual(latest === undefined ? [] : [latest]);
				latest = undefined;
			}

			expect(pending()).toBeLessThanOrEqual(1);
		}
	});
});

test("a release before the frame of the last move ends the drag where it was released", () => {
	const { frames, runAll } = manualFrames();
	const sent: Array<number> = [];
	const places = dragPlaces(frames, (place: number) => sent.push(place));

	places.move(0.2);
	places.release(0.8);
	runAll();

	expect(sent).toEqual([0.8]);
});
