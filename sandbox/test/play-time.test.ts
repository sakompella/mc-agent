import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { playTime } from "../src/bridge/play-time.ts";

describe("playTime", () => {
	test("the limit ends once its time has been played, which playedMs counts: paused time does not count, and a resume before the start does not start it", async () => {
		await hegel.testAsync(async (tc) => {
			const limitMs = tc.draw(gs.integers({ minValue: 1, maxValue: 10_000 }));
			const pauses = tc.draw(gs.arrays(gs.tuples(gs.integers({ minValue: 0, maxValue: 5_000 }), gs.integers({ minValue: 0, maxValue: 5_000 })), { maxSize: 5 }));
			const clock = new VirtualClock();
			const ended: number[] = [];
			const limit = playTime(limitMs, clock, () => ended.push(clock.now()));
			limit.pause();
			limit.resume();
			await clock.advance(1_000);
			expect(limit.playedMs()).toBe(0);
			limit.start();
			let played = 0;
			let pausedMs = 0;

			for (const [playMs, pauseMs] of pauses) {
				if (played + playMs >= limitMs) break;
				await clock.advance(playMs);
				limit.pause();
				await clock.advance(pauseMs);
				limit.resume();
				played += playMs;
				pausedMs += pauseMs;
				expect(limit.playedMs()).toBe(played);
			}

			await clock.advance(limitMs + 1);
			expect(ended).toEqual([1_000 + limitMs + pausedMs]);
		});
	});

	test("playedMs some time ago is what playedMs was then, however the play and the pauses since went", async () => {
		await hegel.testAsync(async (tc) => {
			const steps = tc.draw(gs.arrays(gs.tuples(gs.booleans(), gs.integers({ minValue: 0, maxValue: 5_000 })), { maxSize: 8 }));
			const clock = new VirtualClock();
			const limit = playTime(1_000_000, clock, () => {});
			const seen: { at: number; playedMs: number }[] = [];
			limit.start();

			for (const [pause, forMs] of steps) {
				if (pause) limit.pause();
				else limit.resume();
				await clock.advance(forMs);
				seen.push({ at: clock.now(), playedMs: limit.playedMs() });
			}

			expect(seen.map(({ at }) => ({ at, playedMs: limit.playedMs(clock.now() - at) }))).toEqual(seen);
		});
	});
});
