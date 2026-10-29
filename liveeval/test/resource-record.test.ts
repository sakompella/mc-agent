import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type ResourceSample, resourceSamples, summarize } from "../src/resource-record.ts";

const QUIET = { cpu: 0, memory: 0, io: 0 };

const sample = (fps: number | null, load1: number, tick: number | null = null): ResourceSample => ({
	at: 0,
	host: { cpus: 12, load1, busy: 0.5, pressure: QUIET },
	parts: { client: null, display: null, server: null, broker: null, sandbox: null },
	frames: fps === null ? null : { fps, frame_ms_max: 40, loop_fps: fps * 2, loop_ms_p99: 20, loop_ms_max: 1000 / fps },
	tick: tick === null ? null : { mean_ms: tick / 4, p99_ms: tick },
});

const GC_LOG = [
	"[2026-10-29T01:00:00.000+0000][12.001s][info][gc,start    ] GC(4) Pause Young (Normal) (G1 Evacuation Pause)",
	"[2026-10-29T01:00:00.010+0000][12.011s][info][gc,phases   ] GC(4)   Evacuate Collection Set: 6.1ms",
	"[2026-10-29T01:00:00.012+0000][12.012s][info][gc          ] GC(4) Pause Young (Normal) (G1 Evacuation Pause) 300M->120M(512M) 11.260ms",
	"[2026-10-29T01:00:30.000+0000][42.000s][info][gc          ] GC(5) Pause Remark 200M->180M(512M) 2.750ms",
	"[2026-10-29T01:00:31.000+0000][43.000s][info][gc          ] GC(5) Concurrent Mark Cycle 410.112ms",
].join("\n");

test("the summary takes fps at the median and the rate 99% of seconds reached, the worst loop and tick, overloaded seconds and the GC pauses", () => {
	const samples = [sample(30, 13, 12.5), sample(30, 3), sample(22, 25, 197.3), sample(null, 3), ...Array.from({ length: 96 }, () => sample(29, 3))];

	expect(summarize(samples, GC_LOG)).toEqual({
		samples: 100,
		fps: { p50: 29, p1: 22 },
		loop_fps: { p50: 58, p1: 44 },
		loop_ms_max: 45.5,
		tick_p99_ms_max: 197.3,
		load_over_cpus_s: 2,
		gc: { pauses: 2, total_ms: 14, max_ms: 11.3 },
	});
	expect(summarize([], null)).toEqual({ samples: 0, fps: null, loop_fps: null, loop_ms_max: null, tick_p99_ms_max: null, load_over_cpus_s: 0, gc: null });
});

test("the fps the summary reports are ones a second had, the low one no higher than the median", () => {
	hegel.test((tc) => {
		const rates = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: 250 }), { minSize: 1, maxSize: 200 }));

		const fps = summarize(
			rates.map((rate) => sample(rate, 1)),
			null,
		).fps;

		expect(fps).not.toBeNull();
		expect(rates).toContain(fps?.p50 ?? -1);
		expect(rates).toContain(fps?.p1 ?? -1);
		expect(fps?.p1 ?? 0).toBeLessThanOrEqual(fps?.p50 ?? 0);
		expect(rates.filter((rate) => rate < (fps?.p1 ?? 0)).length).toBeLessThanOrEqual(Math.floor(rates.length / 100));
	});
});

test("a resources.jsonl reads back its samples and leaves out a line cut short", () => {
	const kept = sample(30, 1, 50);

	expect(resourceSamples(`${JSON.stringify(kept)}\n${JSON.stringify(kept).slice(0, 40)}`)).toEqual([kept]);
});
