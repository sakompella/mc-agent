import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { Canvas } from "foldkit";
import type { ResourceSample } from "@lamo/liveeval/resource-record";
import { RESOURCE_COLORS, resourceDrawing } from "../../src/app/page/run/timeline.ts";
import { readResources } from "../../src/server/run-records.ts";
import { scale } from "../../src/view/scale.ts";
import type { ResourcePoint } from "../../src/wire.ts";

const START = 1_800_000_000_000;

const QUIET = { cpu: 0, memory: 0, io: 0 };

const point = (seconds: number, change: Partial<ResourcePoint> = {}): ResourcePoint => ({
	at: START + seconds * 1000,
	client: 0.5,
	server: 0.2,
	busy: 0.4,
	load: 0.5,
	fps: 30,
	loopFps: 60,
	loopMsMax: 20,
	tickMs: null,
	...change,
});

test("the viewer reads each sample's CPU, load per CPU, frames and tick, and nothing from a run without samples", () => {
	const dir = mkdtempSync(join(tmpdir(), "resources-lane-"));

	const sample: ResourceSample = {
		at: START,
		host: { cpus: 12, load1: 18, busy: 0.9, pressure: QUIET },
		parts: { client: { cpu: 1.2, memory_mb: 1200, pressure: QUIET }, display: null, server: null, broker: null, sandbox: null },
		frames: { fps: 24, frame_ms_max: 80, loop_fps: 50, loop_ms_p99: 40, loop_ms_max: 120 },
		tick: { mean_ms: 9, p99_ms: 197 },
	};

	expect(readResources(dir)).toEqual([]);
	writeFileSync(join(dir, "resources.jsonl"), `${JSON.stringify(sample)}\n{"at": 1`);
	expect(readResources(dir)).toEqual([{ at: START, client: 1.2, server: null, busy: 0.9, load: 1.5, fps: 24, loopFps: 50, loopMsMax: 120, tickMs: 197 }]);
});

test("the lane shades the seconds the host was overloaded and marks a slow server tick or client loop cycle", () => {
	const bar = scale(START, START + 60_000, [[START, START + 60_000]]);
	const points = [point(1), point(2, { load: 1.6 }), point(3, { tickMs: 120 }), point(4, { loopMsMax: 400 }), point(5), point(90, { load: 2 })];
	const rects = resourceDrawing(points, bar).filter(Schema.is(Canvas.Rect));

	expect(rects.filter((rect) => rect.fill === RESOURCE_COLORS.overloaded)).toHaveLength(1);
	expect(rects.filter((rect) => rect.fill === RESOURCE_COLORS.spike).map((rect) => Math.round(rect.x + 1))).toEqual([
		Math.round(bar.pos(START + 3000) * 1600),
		Math.round(bar.pos(START + 4000) * 1600),
	]);
});
