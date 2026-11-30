import { expect } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

/** One lease of a hold, in milliseconds: the longest the mod keeps keys held without a renewal. */
export const LEASE_MS = 250;

/** How far apart the broker's UTC times and the simulator's clock may be, in milliseconds. */
export const CLOCK_SLACK_MS = 5;

/** How long to wait for what happens on its own once the broker gets to it, as the test's machine may be loaded; a wait that is met returns at once. */
export const LOADED_WAIT_MS = 30_000;

export const waitUntil = async (held: () => boolean, ms = 3000): Promise<void> => {
	const until = performance.now() + ms;

	while (!held() && performance.now() < until) await Bun.sleep(5);
	expect(held()).toBe(true);
};

export const drawFields = (tc: hegel.TestCase): Record<string, string | number | boolean | null> =>
	Object.fromEntries(
		tc.draw(gs.arrays(gs.tuples(gs.text({ maxSize: 64 }), gs.oneOf<string | number | boolean | null>(gs.text({ maxSize: 40 }), gs.integers(), gs.booleans(), gs.just(null))), { maxSize: 8 })),
	);
