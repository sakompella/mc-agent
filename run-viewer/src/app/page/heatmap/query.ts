import { Option, Schema, SchemaTransformation } from "effect";

export const Metric = Schema.Literals(["dwellS", "visits"]);

export type Metric = typeof Metric.Type;

/** A query key read as `T`: a missing key is a value too, and a value that `encode` gives none for is left out of the URL. */
const key = <E, T>(encoded: Schema.Codec<E, string>, type: Schema.Codec<T>, decode: (given: Option.Option<E>) => T, encode: (value: T) => Option.Option<E>) =>
	Schema.optionalKey(encoded).pipe(Schema.decodeTo(type, SchemaTransformation.transformOptional({ decode: (given) => Option.some(decode(given)), encode: (value) => Option.flatMap(value, encode) })));

const DEFAULT_OPACITY = 70;

const Opacity = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

const Ids = Schema.Array(Schema.String);

/** Run ids have no commas, so a list of them is one key. */
const ids = key(Schema.String, Ids, (given) => Option.match(given, { onNone: () => [], onSome: (list) => list.split(",").filter((id) => id !== "") }), (list) => (list.length > 0 ? Option.some(list.join(",")) : Option.none()));

const chosen = Schema.OptionFromOptional(Schema.String);

const Chosen = Schema.Option(Schema.String);

/** What the heatmap shows, as `HeatmapQuery` reads it from the URL. */
export const HeatmapView = Schema.Struct({
	world: Chosen,
	task: Chosen,
	scene: Chosen,
	agent: Chosen,
	frame: Chosen,
	since: Chosen,
	until: Chosen,
	metric: Metric,
	paths: Schema.Boolean,
	map: Schema.Boolean,
	mapset: Chosen,
	opacity: Opacity,
	hide: Ids,
	pin: Ids,
});

/**
 * The heatmap's URL: the world (a `HeatWorld` key; none, the newest run's), the filters the server applies, then what is drawn:
 * the metric, every path, the map, the set whose map it is (none, the newest run's) and its opacity, and the runs hidden and pinned.
 */
export const HeatmapQuery = Schema.Struct({
	world: chosen,
	task: chosen,
	scene: chosen,
	agent: chosen,
	frame: chosen,
	since: chosen,
	until: chosen,
	metric: key(Metric, Metric, Option.getOrElse(() => "dwellS" as const), (metric) => (metric === "dwellS" ? Option.none() : Option.some(metric))),
	paths: key(Schema.Literal("on"), Schema.Boolean, Option.isSome, (on) => (on ? Option.some("on" as const) : Option.none())),
	map: key(Schema.Literal("off"), Schema.Boolean, Option.isNone, (on) => (on ? Option.none() : Option.some("off" as const))),
	mapset: chosen,
	opacity: key(Schema.NumberFromString.pipe(Schema.decodeTo(Opacity)), Opacity, Option.getOrElse(() => DEFAULT_OPACITY), (opacity) => (opacity === DEFAULT_OPACITY ? Option.none() : Option.some(opacity))),
	hide: ids,
	pin: ids,
});

export type HeatmapView = typeof HeatmapView.Type;

/** The heatmap with nothing in its query. */
export const firstView: HeatmapView = Schema.decodeSync(HeatmapQuery)({});
