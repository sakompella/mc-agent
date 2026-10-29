import { Option, Schema } from "effect";
import { contentLines } from "@lamo/core/lines";
import { round } from "@lamo/core/python-numbers";

/** The evaluator's 1 Hz resource samples of a run, in its directory (docs/LOGS.md, "Resources"). */
export const RESOURCES = "resources.jsonl";

/** The client JVM's garbage-collection log over the run, copied from the set's client. */
export const CLIENT_GC_LOG = "client-gc.log";

/** Stall time of some tasks (PSI `some`) in milliseconds per second. */
const Pressure = Schema.Struct({ cpu: Schema.Number, memory: Schema.Number, io: Schema.Number });

export type Pressure = typeof Pressure.Type;

/** What a part used over the second before its sample: CPU in cores, memory in MB, and the pressure of its cgroup when it has one to itself. */
export const PartUse = Schema.Struct({ cpu: Schema.Number, memory_mb: Schema.Number, pressure: Schema.NullOr(Pressure) });

export type PartUse = typeof PartUse.Type;

export const PART_NAMES = ["client", "display", "server", "broker", "sandbox"] as const;

export type PartName = (typeof PART_NAMES)[number];

/** The client's drawn frames and loop cycles over the second before the sample, from the mod's `/stats`; the `loop_` figures are null from a mod older than #214. */
export const Frames = Schema.Struct({
	fps: Schema.Number,
	frame_ms_max: Schema.Number,
	loop_fps: Schema.NullOr(Schema.Number),
	loop_ms_p99: Schema.NullOr(Schema.Number),
	loop_ms_max: Schema.NullOr(Schema.Number),
});

export type Frames = typeof Frames.Type;

/** One line of `resources.jsonl`. A part, `frames` or `tick` the recorder could not read that second is null; `tick` is a 5 s window of the server's `tick query`, on the sample after it was read. */
export const ResourceSample = Schema.Struct({
	at: Schema.Number,
	host: Schema.Struct({ cpus: Schema.Int, load1: Schema.Number, busy: Schema.Number, pressure: Pressure }),
	parts: Schema.Struct({
		client: Schema.NullOr(PartUse),
		display: Schema.NullOr(PartUse),
		server: Schema.NullOr(PartUse),
		broker: Schema.NullOr(PartUse),
		sandbox: Schema.NullOr(PartUse),
	}),
	frames: Schema.NullOr(Frames),
	tick: Schema.NullOr(Schema.Struct({ mean_ms: Schema.Number, p99_ms: Schema.Number })),
});

export type ResourceSample = typeof ResourceSample.Type;

const Rate = Schema.NullOr(Schema.Struct({ p50: Schema.Number, p1: Schema.Number }));

/** The run record's summary of the samples (`recordings.resources`). `p1` is the rate 99% of seconds reached. */
export const ResourcesSummary = Schema.Struct({
	samples: Schema.Int,
	fps: Rate,
	loop_fps: Rate,
	loop_ms_max: Schema.NullOr(Schema.Number),
	tick_p99_ms_max: Schema.NullOr(Schema.Number),
	load_over_cpus_s: Schema.Number,
	gc: Schema.NullOr(Schema.Struct({ pauses: Schema.Int, total_ms: Schema.Number, max_ms: Schema.Number })),
});

export type ResourcesSummary = typeof ResourcesSummary.Type;

const decodeSample = Schema.decodeUnknownOption(Schema.fromJsonString(ResourceSample));

/** The samples of a `resources.jsonl` text; a line that is not one (the half-written last line of a live run) is left out. */
export const resourceSamples = (text: string): ReadonlyArray<ResourceSample> => contentLines(text).flatMap((line) => Option.toArray(decodeSample(line)));

const GC_PAUSE = /\[gc\s*\] GC\(\d+\) Pause\b.*?([\d.]+)ms\s*$/;

/** The length in ms of each pause a JVM's unified GC log (`-Xlog:gc*`) reports on its `gc` tag. */
export const gcPauses = (log: string): ReadonlyArray<number> =>
	log.split("\n").flatMap((line) => {
		const pause = GC_PAUSE.exec(line);

		return pause === null ? [] : [Number(pause[1])];
	});

const nearestRank = (ordered: ReadonlyArray<number>, share: number): number => ordered[Math.max(Math.ceil(share * ordered.length), 1) - 1] ?? Number.NaN;

const rate = (values: ReadonlyArray<number>) => {
	const ordered = values.toSorted((a, b) => a - b);

	return ordered.length === 0 ? null : { p50: round(nearestRank(ordered, 0.5), 1), p1: round(nearestRank(ordered, 0.01), 1) };
};

const highest = (values: ReadonlyArray<number>): number | null => (values.length === 0 ? null : round(Math.max(...values), 1));

/** The run record's summary of a run's samples and, when the client logged it, its GC log over the run. */
export const summarize = (samples: ReadonlyArray<ResourceSample>, gcLog: string | null): ResourcesSummary => {
	const frames = samples.flatMap((sample) => (sample.frames === null ? [] : [sample.frames]));
	const loops = frames.flatMap((each) => (each.loop_fps === null ? [] : [each.loop_fps]));
	const pauses = gcLog === null ? null : gcPauses(gcLog);

	return {
		samples: samples.length,
		fps: rate(frames.map((each) => each.fps)),
		loop_fps: rate(loops),
		loop_ms_max: highest(frames.flatMap((each) => (each.loop_ms_max === null ? [] : [each.loop_ms_max]))),
		tick_p99_ms_max: highest(samples.flatMap((sample) => (sample.tick === null ? [] : [sample.tick.p99_ms]))),
		load_over_cpus_s: samples.filter((sample) => sample.host.load1 > sample.host.cpus).length,
		gc:
			pauses === null
				? null
				: {
						pauses: pauses.length,
						total_ms: round(
							pauses.reduce((total, pause) => total + pause, 0),
							1,
						),
						max_ms: highest(pauses) ?? 0,
					},
	};
};
