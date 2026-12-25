import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Option, Predicate, Schema } from "effect";
import { telemetryLost } from "@lamo/liveeval/availability";
import { serverDirOf } from "@lamo/liveeval/run-files";
import { Described, parseJson } from "@lamo/liveeval/run-record";
import { type ServerEvent, serverEvents } from "@lamo/liveeval/telemetry";
import { fieldOf } from "@lamo/core/json";
import { round } from "@lamo/core/python-numbers";
import { pythonStr } from "@lamo/core/python-text";
import { type Cell, HeatFacets, type Heatmap, type HeatWorld, type Region, type Track, type World } from "../wire.ts";
import { readText } from "./python.ts";
import { readResult, type ResultRow } from "./run-records.ts";

/**
 * The player's positions from the evaluator's server telemetry (`server.jsonl`, docs/LOGS.md): one run's path, and heatmaps over runs. Evaluator data; the agent never sees it.
 * A sample's `at` is on the evaluator's clock: the server's time less the clock offset `liveeval` measured. A heatmap cell is one block column, `floor(x)` by `floor(z)`.
 */

const SERVER_TICK_S = 0.05;

const numberAt = (event: ServerEvent, key: string): number => {
	const value = event[key];

	return Predicate.isNumber(value) ? value : Number.NaN;
};

/** A player's track from the server telemetry's events. */
export const readTrack = (events: ReadonlyArray<ServerEvent>, player: string, clockOffsetS: number): Track => {
	const start = events.find((event) => event.type === "run_start");

	if (start === undefined) throw new Error("server.jsonl has no run_start");
	const offsetMs = clockOffsetS * 1000;
	const mine = events.filter((event) => event.player === player);
	const at = (event: ServerEvent) => round(event.ms - offsetMs, 0);

	return {
		sampleS: numberAt(start, "sample_every_ticks") * SERVER_TICK_S,
		samples: mine.flatMap((event) => (event.type === "tick" ? [{ at: at(event), x: round(numberAt(event, "x"), 2), y: round(numberAt(event, "y"), 2), z: round(numberAt(event, "z"), 2) }] : [])),
		deaths: mine.flatMap((event) => (event.type === "death" ? [at(event)] : [])),
	};
};

/** What the evaluator measured of the server, when it kept the telemetry, whole or with events lost: `clock_offset_s` puts the server's times on the run's clock. */
const clockOffset = (result: ResultRow): number | undefined => {
	const offset = fieldOf(result.server, "clock_offset_s");
	const kept = fieldOf(result.server, "status") === "ok" || telemetryLost(result.server);

	return kept && Predicate.isNumber(offset) ? offset : undefined;
};

/** Where a run's track is: its telemetry file, whose player it is and the clock offset, with a `key` that changes when the file does. */
interface TrackSource {
	readonly path: string;
	readonly player: string;
	readonly offset: number;
	readonly key: string;
}

/** Where the run's track is, or none when the evaluator kept no telemetry for it. A team player's is in the team run's telemetry. */
const trackSource = (evalDir: string, result: ResultRow): TrackSource | undefined => {
	const offset = clockOffset(result);
	const team = fieldOf(result.bench ?? null, "team_run");
	const path = join(serverDirOf(evalDir, Predicate.isString(team) ? team : undefined), "server.jsonl");
	const stat = statSync(path, { bigint: true, throwIfNoEntry: false });

	if (offset === undefined || stat === undefined || !stat.isFile()) return undefined;
	const player = result.player || result.set || "lamo";

	return { path, player, offset, key: JSON.stringify([path, String(stat.mtimeNs), player, offset]) };
};

/** The track at `source`, or none when its file has lost its first line or never had the player's positions. */
const readSource = ({ path, player, offset }: TrackSource): Track | undefined => {
	// A team's file has every player's ticks, up to hundreds of MB, so the others' lines go before they are decoded.
	const mine = (readText(path) ?? "").split("\n").filter((line) => line.includes(`"${player}"`) || line.includes('"run_start"'));
	const events = serverEvents(mine.join("\n"));

	if (!events.some((event) => event.type === "run_start")) return undefined;
	const track = readTrack(events, player, offset);

	return track.samples.length === 0 ? undefined : track;
};

const TRACKS_KEPT = 8;

const tracks = new Map<string, Track | undefined>();

/** The run's track, or none when it has none that reads. The last few read are kept. */
export const trackOf = (evalDir: string, result: ResultRow): Track | undefined => {
	const source = trackSource(evalDir, result);

	if (source === undefined || tracks.has(source.key)) return source === undefined ? undefined : tracks.get(source.key);
	const track = readSource(source);

	if (tracks.size >= TRACKS_KEPT) tracks.delete(tracks.keys().next().value ?? "");
	tracks.set(source.key, track);

	return track;
};

/** What the heatmap shows of a track: its columns and its path. */
interface Heat {
	readonly sampleS: number;
	readonly cells: ReadonlyArray<Cell>;
	readonly path: ReadonlyArray<readonly [number, number]>;
}

const heats = new Map<string, Heat | undefined>();

/** The heat of the run's track, or none when it has none that reads. Every run's is kept, a few KB each, and not its track, which has a sample for every tick. */
const heatOf = (evalDir: string, result: ResultRow): Heat | undefined => {
	const source = trackSource(evalDir, result);

	if (source === undefined || heats.has(source.key)) return source === undefined ? undefined : heats.get(source.key);
	const track = readSource(source);
	const heat = track === undefined ? undefined : { sampleS: track.sampleS, cells: cells(track), path: path(track) };

	heats.set(source.key, heat);

	return heat;
};

const decodeDescribed = Schema.decodeUnknownOption(Described);

/** The world a run played in, from its trial description's restoration: a template put back into the task world, or the arena. A run from before trial descriptions is in the arena when the evaluator gave it an arena region. */
export const worldOf = (evalDir: string, result: ResultRow): World => {
	const text = readText(join(evalDir, "description.json"));

	const restoration = Option.fromUndefinedOr(text).pipe(
		Option.flatMap(Option.liftThrowable(parseJson)),
		Option.flatMap(decodeDescribed),
		Option.map((described) => described.description.restoration),
	);

	if (Option.isSome(restoration) && restoration.value.template !== undefined) return { kind: "template", name: restoration.value.template.name, seed: String(restoration.value.template.seed) };

	return Option.exists(restoration, (restored) => restored.method === "region-clone") || result.region !== undefined ? { kind: "arena" } : { kind: "unrecorded" };
};

/** A world's name in a URL: `arena`, `template/<name>/<seed>` or `unrecorded`. */
export const worldKey = (world: World): string => (world.kind === "template" ? `template/${world.name}/${world.seed}` : world.kind);

const regionOf = (region: ReadonlyArray<number> | undefined): Region | null => {
	const [x0, y0, z0, x1, y1, z1, ...rest] = region ?? [];

	return x0 === undefined || y0 === undefined || z0 === undefined || x1 === undefined || y1 === undefined || z1 === undefined || rest.length > 0 ? null : [x0, y0, z0, x1, y1, z1];
};

/** A run the evaluator recorded positions for, with its world, what the heatmap filters on and how it ended. */
export interface TrackedRun {
	readonly id: string;
	readonly world: World;
	readonly task: string | null;
	readonly scene: string;
	readonly agent: string;
	readonly label: string | null;
	readonly set: string;
	readonly frame: string | null;
	readonly date: string;
	readonly region: Region | null;
	readonly end: string | null;
	readonly done: boolean;
	readonly timeToDoneS: number | null;
	readonly runS: number | null;
	readonly heat: Heat;
}

const trackedRun = (id: string, evalDir: string, result: ResultRow, heat: Heat): TrackedRun => {
	const size = result.mode === "agent" ? result.source_frame_size : null;

	return {
		id,
		world: worldOf(evalDir, result),
		task: result.task,
		scene: result.scenario,
		agent: result.mode === "human" ? "human" : result.agent || "controller",
		label: result.label,
		set: result.set || "lamo",
		frame: size === null ? null : `${size.width}x${size.height}`,
		date: `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`,
		region: regionOf(result.region),
		end: result.end,
		done: result.done,
		timeToDoneS: result.time_to_done_s,
		runS: result.run_s,
		heat,
	};
};

const isDirectory = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

const trackedRuns = (evalsRoot: string): ReadonlyArray<TrackedRun> =>
	readdirSync(evalsRoot)
		.flatMap((id) => {
			const dir = join(evalsRoot, id);
			const result = isDirectory(dir) ? readResult(dir) : undefined;
			const heat = result === undefined ? undefined : heatOf(dir, result);

			return result === undefined || heat === undefined ? [] : [trackedRun(id, dir, result, heat)];
		})
		.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

type Facet = (typeof HeatFacets)[number];

/** Which runs a heatmap covers: those of one world (by `worldKey`; unset, the world of the newest run the rest admit), an unset facet matches every run, and the dates (`YYYY-MM-DD`) are inclusive. */
export interface Filters {
	readonly world: string | undefined;
	readonly facets: Readonly<Partial<Record<Facet, string>>>;
	readonly since: string | undefined;
	readonly until: string | undefined;
}

export class FilterInvalid extends Error {}

const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const DAY_MS = 86_400_000;

const isLeap = (year: number): boolean => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

const digits = (text: string, at: number, count: number): number | undefined => {
	const part = text.slice(at, at + count);

	return part.length === count && /^[0-9]+$/.test(part) ? Number(part) : undefined;
};

/** The midnight starting a day of the proleptic Gregorian calendar, in UTC; any year, 1 to 99 included. */
const midnight = (year: number, month: number, day: number): Date => {
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);

	return date;
};

/** The day of an ISO week date, as Python's `_isoweek_to_gregorian` finds it: week 1 holds the year's first Thursday. Undefined for a week or weekday the year does not have. */
const fromIsoWeek = (year: number, week: number, weekday: number): Date | undefined => {
	const firstWeekday = (midnight(year, 1, 1).getUTCDay() + 6) % 7;
	const weeks = firstWeekday === 3 || (firstWeekday === 2 && isLeap(year)) ? 53 : 52;

	if (year < 1 || year > 9999 || week < 1 || week > weeks || weekday < 1 || weekday > 7) return undefined;
	const weekOneMonday = 1 - firstWeekday + (firstWeekday > 3 ? 7 : 0);

	return new Date(midnight(year, 1, weekOneMonday).getTime() + ((week - 1) * 7 + weekday - 1) * DAY_MS);
};

/** The year, month and day Python's C `parse_isoformat_date` reads: `YYYY-MM-DD`, `YYYYMMDD` and the week dates `YYYY-Www[-D]` and `YYYYWww[D]`, the dash used throughout or nowhere; characters after the last field are not read. */
const isoParts = (text: string): readonly [number, number, number] | undefined => {
	const year = digits(text, 0, 4);

	if (year === undefined || ![7, 8, 10].includes(text.length)) return undefined;
	const dashed = text.charAt(4) === "-";
	const at = dashed ? 5 : 4;
	const separated = (position: number): boolean => (text.charAt(position) === "-") === dashed;

	if (text.charAt(at) === "W") {
		const week = digits(text, at + 1, 2);
		const weekday = text.length > at + 3 ? (separated(at + 3) ? digits(text, at + 3 + (dashed ? 1 : 0), 1) : undefined) : 1;
		const day = week === undefined || weekday === undefined ? undefined : fromIsoWeek(year, week, weekday);

		return day === undefined ? undefined : [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()];
	}

	const month = digits(text, at, 2);
	const day = separated(at + 2) ? digits(text, at + 2 + (dashed ? 1 : 0), 2) : undefined;

	return month === undefined || day === undefined ? undefined : [year, month, day];
};

/** Python 3.14's `date.fromisoformat(text).isoformat()`, with its error message for a text it refuses. */
export const isoDate = (text: string): string => {
	const parts = isoParts(text);

	if (parts === undefined) throw new FilterInvalid(`Invalid isoformat string: ${pythonStr([text]).slice(1, -1)}`);
	const [year, month, day] = parts;

	if (year < 1 || year > 9999) throw new FilterInvalid(`year must be in 1..9999, not ${year}`);

	if (month < 1 || month > 12) throw new FilterInvalid(`month must be in 1..12, not ${month}`);
	const days = month === 2 && isLeap(year) ? 29 : (DAYS[month - 1] ?? 31);

	if (day < 1 || day > days) throw new FilterInvalid(`day ${day} must be in range 1..${days} for month ${month} in year ${year}`);

	return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};

/** The filters a query names; a date Python's `date.fromisoformat` refuses is a `FilterInvalid` with its message. */
export const parseFilters = (query: URLSearchParams): Filters => {
	const given = (name: string): string | undefined => {
		const values = query.getAll(name).filter((value) => value !== "");

		return values.at(-1);
	};

	const day = (name: string): string | undefined => {
		const text = given(name);

		return text === undefined ? undefined : isoDate(text);
	};

	const facets = Object.fromEntries(
		HeatFacets.flatMap((name) => {
			const value = given(name);

			return value === undefined ? [] : [[name, value]];
		}),
	);

	return { world: given("world"), facets, since: day("since"), until: day("until") };
};

const admits = (filters: Filters, run: TrackedRun): boolean =>
	HeatFacets.every((name) => filters.facets[name] === undefined || run[name] === filters.facets[name]) && (filters.since ?? run.date) <= run.date && run.date <= (filters.until ?? run.date);

const cellKey = (x: number, z: number): string => `${x},${z}`;

export const cells = (track: Track): ReadonlyArray<Cell> => {
	const found = new Map<string, { x: number; z: number; dwellS: number; visits: number }>();
	let previous: string | undefined;

	for (const sample of track.samples) {
		const [x, z] = [Math.floor(sample.x), Math.floor(sample.z)];
		const key = cellKey(x, z);
		const cell = found.get(key) ?? { x, z, dwellS: 0, visits: 0 };
		cell.dwellS += track.sampleS;

		if (key !== previous) cell.visits += 1;

		found.set(key, cell);
		previous = key;
	}

	return [...found.values()].toSorted((a, b) => a.x - b.x || a.z - b.z).map((cell) => ({ ...cell, dwellS: round(cell.dwellS, 2) }));
};

/** Where the feet came into each column, then where they ended: the run's path at the heatmap's resolution. */
export const path = (track: Track): ReadonlyArray<readonly [number, number]> => {
	const points: Array<readonly [number, number]> = [];
	let previous: string | undefined;

	for (const sample of track.samples) {
		const key = cellKey(Math.floor(sample.x), Math.floor(sample.z));

		if (key !== previous) points.push([sample.x, sample.z]);

		previous = key;
	}

	const last = track.samples.at(-1);
	const end = points.at(-1);

	if (last !== undefined && end !== undefined && (end[0] !== last.x || end[1] !== last.z)) points.push([last.x, last.z]);

	return points;
};

const unique = (values: ReadonlyArray<string | null>): ReadonlyArray<string> => [...new Set(values.filter(Predicate.isNotNull))].toSorted();

/** Each world with how many runs it holds and the newest of them on each set. */
const worldsOf = (every: ReadonlyArray<TrackedRun>): ReadonlyArray<HeatWorld> =>
	[...Map.groupBy(every, (run) => worldKey(run.world)).entries()].flatMap(([key, runs]) =>
		Option.toArray(Option.fromUndefinedOr(runs[0])).map(({ world }) => ({ key, world, runs: runs.length, newest: Object.fromEntries(runs.map((run) => [run.set, run.id])) })),
	);

/** The runs of one world the filters admit, with every world to choose from; the facets offered are the world's own. */
export const heatmap = (evalsRoot: string, filters: Filters, replayable: (run: string) => boolean): Heatmap => {
	const every = trackedRuns(evalsRoot);
	const newest = every.findLast((run) => admits(filters, run)) ?? every.at(-1);
	const world = filters.world ?? (newest === undefined ? null : worldKey(newest.world));
	const mine = every.filter((run) => worldKey(run.world) === world);
	const options = { task: unique(mine.map((run) => run.task)), scene: unique(mine.map((run) => run.scene)), agent: unique(mine.map((run) => run.agent)), frame: unique(mine.map((run) => run.frame)) };
	const runs = mine.filter((run) => admits(filters, run)).map(({ heat, ...run }) => ({ ...run, replay: replayable(run.id), ...heat }));

	return { worlds: worldsOf(every), world, runs, options };
};
