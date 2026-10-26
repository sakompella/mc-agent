import { Effect, Option, Queue, Schema, Stream } from "effect";
import { AsyncData, Command, Mount, Update } from "foldkit";
import { defineMessageUnion } from "foldkit/message";
import { replaceUrl } from "foldkit/navigation";
import { defineTaggedUnion } from "foldkit/schema";
import { modifyFields } from "foldkit/struct";
import { heatmapRouter } from "../../route.ts";
import { compose, tiles } from "../../../view/bluemap.ts";
import { tally, toggled, only } from "../../../view/heat.ts";
import { Heatmap, type HeatRun, type World } from "../../../wire.ts";
import { firstView, HeatmapView, Metric } from "./query.ts";

// MODEL

export const HeatAnswer = AsyncData.Schema(Heatmap, Schema.String);

/** The two maps each set's BlueMap renders: the arena in the main world, and the task world templates are put back into. */
export const MapName = Schema.Literals(["arena", "task"]);

export type MapName = typeof MapName.Type;

export const Box = Schema.Struct({ x0: Schema.Int, z0: Schema.Int, x1: Schema.Int, z1: Schema.Int });

/** Which render goes under the heat: a set's map over the heat's box. */
export const Ground = Schema.Struct({ set: Schema.String, map: MapName, box: Box });

export type Ground = typeof Ground.Type;

/** BlueMap's render under the heat: none (the map is off, or the world has no map), being fetched, not on this host, or an image of the box, one pixel a block. */
export const Terrain = defineTaggedUnion({
	None: {},
	Loading: { ground: Ground },
	Missing: { ground: Ground },
	Shown: { ground: Ground, image: Schema.String },
});

export type Terrain = typeof Terrain.Type;

/** The map's room on the page in CSS pixels, and device pixels to each. */
export const Room = Schema.Struct({ width: Schema.Number, height: Schema.Number, density: Schema.Number });

export const Column = Schema.Struct({ x: Schema.Int, z: Schema.Int });

/**
 * The heatmap page: what the URL asks it to show (`view`), the server's answer for the world and filters of `asked`, the run row and the block
 * column the pointer is over, the map's room and the terrain under it.
 */
export const Model = Schema.Struct({
	view: HeatmapView,
	asked: Schema.String,
	heat: HeatAnswer.schema,
	hovered: Schema.Option(Schema.String),
	pointer: Schema.Option(Column),
	room: Room,
	terrain: Terrain,
});

export type Model = typeof Model.Type;

export const Facet = Schema.Literals(["task", "scene", "agent", "frame", "since", "until"]);

export type Facet = typeof Facet.Type;

// MESSAGE

export const Message = defineMessageUnion({
	LoadedHeat: { asked: Schema.String, heat: Heatmap },
	FailedHeat: { asked: Schema.String, error: Schema.String },
	ChoseWorld: { world: Schema.String },
	ChoseFacet: { facet: Facet, value: Schema.String },
	ChoseMetric: { metric: Metric },
	ToggledPaths: {},
	ToggledMap: {},
	ChoseMapSet: { set: Schema.String },
	ChoseOpacity: { opacity: Schema.Number },
	ClickedRun: { run: Schema.String },
	ClickedOnly: { run: Schema.String },
	ClickedHide: { run: Schema.String },
	ClickedShowAll: {},
	HoveredRun: { run: Schema.Option(Schema.String) },
	PointedAt: { column: Column },
	LeftMap: {},
	MeasuredMap: { room: Room },
	LoadedTerrain: { ground: Ground, image: Schema.String },
	MissedTerrain: { ground: Ground },
	CompletedNavigation: {},
});

export type Message = typeof Message.Type;

// COMMAND

class RequestFailed extends Schema.TaggedError<RequestFailed>()("RequestFailed", { reason: Schema.String }) {}

const fetched = (url: string) => Effect.tryPromise({ try: () => fetch(url), catch: (error) => new RequestFailed({ reason: String(error) }) });

/** The query the server reads: the world and the filters; the rest of the view is the page's own. */
export const askedOf = (view: HeatmapView): string =>
	new URLSearchParams((["world", "task", "scene", "agent", "frame", "since", "until"] as const).flatMap((name) => Option.toArray(Option.map(view[name], (value) => [name, value])))).toString();

export const LoadHeat = Command.define("LoadHeat", {
	args: { asked: Schema.String },
	messages: [Message.LoadedHeat, Message.FailedHeat],
	execute: ({ asked }) =>
		fetched(`/api/heatmap?${asked}`).pipe(
			Effect.flatMap((response) => Effect.tryPromise({ try: () => response.text(), catch: (error) => new RequestFailed({ reason: String(error) }) }).pipe(Effect.map((text) => ({ response, text })))),
			Effect.flatMap(({ response, text }) => (response.ok ? Schema.decodeEffect(Schema.fromJsonString(Heatmap))(text).pipe(Effect.mapError((error) => new RequestFailed({ reason: String(error) }))) : Effect.fail(new RequestFailed({ reason: `${response.status}: ${text}` })))),
			Effect.map((heat) => Message.LoadedHeat({ asked, heat })),
			Effect.catch((error) => Effect.succeed(Message.FailedHeat({ asked, error: error.reason }))),
		),
});

const BlueMapSettings = Schema.Struct({ lowres: Schema.Struct({ tileSize: Schema.Tuple([Schema.Int, Schema.Int]) }) });

/** A tile's pixels, or none when the map has no tile there. */
const tilePixels = (url: string) =>
	Effect.promise(async () => {
		const image = new Image();
		image.src = url;

		try {
			await image.decode();
		} catch {
			return undefined;
		}

		const scratch = document.createElement("canvas");
		scratch.width = image.naturalWidth;
		scratch.height = image.naturalHeight;
		const context = scratch.getContext("2d", { willReadFrequently: true });
		context?.drawImage(image, 0, 0);

		return context?.getImageData(0, 0, scratch.width, scratch.height).data;
	});

const pictured = (box: Ground["box"], pixels: Uint8ClampedArray<ArrayBuffer>): string => {
	const canvas = document.createElement("canvas");
	canvas.width = box.x1 - box.x0;
	canvas.height = box.z1 - box.z0;
	canvas.getContext("2d")?.putImageData(new ImageData(pixels, canvas.width, canvas.height), 0, 0);

	return canvas.toDataURL();
};

export const mapUrl = (ground: Ground): string => `/api/sets/${encodeURIComponent(ground.set)}/maps/${ground.map}`;

/** BlueMap's low-res tiles over the ground's box, put together as one image. */
export const LoadTerrain = Command.define("LoadTerrain", {
	args: { ground: Ground },
	messages: [Message.LoadedTerrain, Message.MissedTerrain],
	execute: ({ ground }) =>
		Effect.gen(function* () {
			const response = yield* fetched(`${mapUrl(ground)}/settings.json`);

			if (!response.ok) return Message.MissedTerrain({ ground });

			const settings = yield* Effect.tryPromise({ try: () => response.text(), catch: (error) => new RequestFailed({ reason: String(error) }) }).pipe(
				Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(BlueMapSettings))),
				Effect.mapError((error) => new RequestFailed({ reason: String(error) })),
			);

			const [size] = settings.lowres.tileSize;
			const found = yield* Effect.forEach(tiles(ground.box, size), (tile) => tilePixels(`${mapUrl(ground)}/tiles/1/x${tile.tx}/z${tile.tz}.png`).pipe(Effect.map((pixels) => [`${tile.tx},${tile.tz}`, pixels] as const)), { concurrency: 8 });
			const byTile = new Map(found);

			return Message.LoadedTerrain({ ground, image: pictured(ground.box, compose(ground.box, size, (tile) => byTile.get(`${tile.tx},${tile.tz}`))) });
		}).pipe(Effect.catch(() => Effect.succeed(Message.MissedTerrain({ ground })))),
});

export const Navigate = Command.define("Navigate", { args: { url: Schema.String }, messages: [Message.CompletedNavigation], execute: ({ url }) => replaceUrl(url).pipe(Effect.as(Message.CompletedNavigation())) });

// MOUNT

/** The map's room: its size as the page lays it out, again whenever that changes. */
export const MeasureMap = Mount.defineStream("MeasureMap", {
	messages: [Message.MeasuredMap],
	execute: ({ element }) =>
		Stream.callback<typeof Message.MeasuredMap.Type>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const observer = new ResizeObserver(() => {
						const box = element.getBoundingClientRect();
						Queue.offerUnsafe(queue, Message.MeasuredMap({ room: { width: box.width, height: box.height, density: devicePixelRatio || 1 } }));
					});

					observer.observe(element);

					return observer;
				}),
				(observer) => Effect.sync(() => observer.disconnect()),
			).pipe(Effect.andThen(Effect.never)),
		),
});

// UPDATE

type Return = Update.Return<Model, Message>;

const answered = (model: Model): Option.Option<Heatmap> => AsyncData.getData(model.heat);

/** The world the page shows: the one its view names, else the one the server chose. */
export const shownWorld = (view: HeatmapView, heat: Heatmap): Option.Option<{ readonly key: string; readonly world: World }> =>
	Option.fromUndefinedOr(heat.worlds.find((candidate) => candidate.key === Option.getOrElse(view.world, () => heat.world ?? "")));

/** The set whose map goes under the heat: the one the view names, else the set the world's newest run played on. */
export const mapSetOf = (view: HeatmapView, heat: Heatmap): Option.Option<string> =>
	Option.orElse(view.mapset, () => Option.map(Option.fromUndefinedOr(heat.runs.at(-1)), (run: HeatRun) => run.set));

const MAP_OF: Readonly<Record<World["kind"], Option.Option<MapName>>> = { arena: Option.some("arena"), template: Option.some("task"), unrecorded: Option.none() };

/** The render the view wants under the heat, once the heat is in: none when the map is off, the world has no map, or there are no runs. */
export const groundOf = (view: HeatmapView, heat: Heatmap): Option.Option<Ground> =>
	Option.all({ shown: shownWorld(view, heat), set: mapSetOf(view, heat) }).pipe(
		Option.filter(() => view.map && heat.runs.length > 0),
		Option.flatMap(({ shown, set }) => Option.map(MAP_OF[shown.world.kind], (map) => ({ set, map, box: tally(heat.runs, new Set()).box }))),
	);

const groundIn = (terrain: Terrain): Option.Option<Ground> =>
	Terrain.match(terrain, { None: () => Option.none(), Loading: ({ ground }) => Option.some(ground), Missing: ({ ground }) => Option.some(ground), Shown: ({ ground }) => Option.some(ground) });

const sameGround = (a: Ground, b: Ground): boolean => a.set === b.set && a.map === b.map && (["x0", "z0", "x1", "z1"] as const).every((corner) => a.box[corner] === b.box[corner]);

/** Fetches the terrain the view wants when it is not the one held. */
const withTerrain = (model: Model): Return => {
	const wanted = Option.flatMap(answered(model), (heat) => groundOf(model.view, heat));
	const held = groundIn(model.terrain);

	if (Option.isNone(wanted)) return { model: Option.isNone(held) ? model : modifyFields(model, { terrain: () => Terrain.None() }) };

	if (Option.isSome(held) && sameGround(held.value, wanted.value)) return { model };

	return { model: modifyFields(model, { terrain: () => Terrain.Loading({ ground: wanted.value }) }), commands: [LoadTerrain({ ground: wanted.value })] };
};

/** Arriving at the heatmap's URL: the view is what it says, and the server is asked again when the world or the filters changed. */
export const enter = (model: Model, view: HeatmapView): Return => {
	const asked = askedOf(view);
	const viewed = modifyFields(model, { view: () => view });

	if (asked === model.asked && !AsyncData.isIdle(model.heat)) return withTerrain(viewed);
	const loading = modifyFields(viewed, { asked: () => asked, heat: () => HeatAnswer.Loading() });

	return { model: loading, commands: [LoadHeat({ asked })] };
};

/** Shows another view by putting it in the URL; `enter` takes it from there. A view that leaves the world unnamed names the one shown, so the world stays put. */
const navigate = (model: Model, change: (view: HeatmapView) => HeatmapView): Return => {
	const view = change(model.view);
	const world = Option.orElse(view.world, () => Option.flatMap(answered(model), (heat) => Option.fromNullOr(heat.world)));

	return { model, commands: [Navigate({ url: heatmapRouter({ ...view, world }) })] };
};

const runIds = (model: Model): ReadonlyArray<string> => Option.match(answered(model), { onNone: () => [], onSome: (heat) => heat.runs.map((run) => run.id) });

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		LoadedHeat: ({ asked, heat }) => (asked === model.asked ? withTerrain(modifyFields(model, { heat: () => HeatAnswer.Success({ data: heat }) })) : { model }),
		FailedHeat: ({ asked, error }) => ({ model: asked === model.asked ? modifyFields(model, { heat: () => HeatAnswer.Failure({ error }) }) : model }),
		ChoseWorld: ({ world }) =>
			navigate(model, (view) => ({ ...view, world: Option.some(world), task: Option.none(), scene: Option.none(), agent: Option.none(), frame: Option.none(), mapset: Option.none(), hide: [], pin: [] })),
		ChoseFacet: ({ facet, value }) => navigate(model, (view) => ({ ...view, [facet]: value === "" ? Option.none() : Option.some(value) })),
		ChoseMetric: ({ metric }) => navigate(model, (view) => ({ ...view, metric })),
		ToggledPaths: () => navigate(model, (view) => ({ ...view, paths: !view.paths })),
		ToggledMap: () => navigate(model, (view) => ({ ...view, map: !view.map })),
		ChoseMapSet: ({ set }) => navigate(model, (view) => ({ ...view, mapset: Option.some(set) })),
		ChoseOpacity: ({ opacity }) => navigate(model, (view) => ({ ...view, opacity: Math.round(Math.min(100, Math.max(0, opacity))) })),
		ClickedRun: ({ run }) => navigate(model, (view) => ({ ...view, pin: [...toggled(new Set(view.pin), run)] })),
		ClickedOnly: ({ run }) => navigate(model, (view) => ({ ...view, hide: [...only(runIds(model), new Set(view.hide), run)] })),
		ClickedHide: ({ run }) => navigate(model, (view) => ({ ...view, hide: [...toggled(new Set(view.hide), run)] })),
		ClickedShowAll: () => navigate(model, (view) => ({ ...view, hide: [] })),
		HoveredRun: ({ run }) => ({ model: modifyFields(model, { hovered: () => run }) }),
		PointedAt: ({ column }) => ({ model: modifyFields(model, { pointer: () => Option.some(column) }) }),
		LeftMap: () => ({ model: modifyFields(model, { pointer: () => Option.none() }) }),
		MeasuredMap: ({ room }) => ({ model: modifyFields(model, { room: () => room }) }),
		LoadedTerrain: ({ ground, image }) => ({ model: Option.exists(groundIn(model.terrain), (held) => sameGround(held, ground)) ? modifyFields(model, { terrain: () => Terrain.Shown({ ground, image }) }) : model }),
		MissedTerrain: ({ ground }) => ({ model: Option.exists(groundIn(model.terrain), (held) => sameGround(held, ground)) ? modifyFields(model, { terrain: () => Terrain.Missing({ ground }) }) : model }),
		CompletedNavigation: () => ({ model }),
	});

export const init: Model = { view: firstView, asked: "", heat: HeatAnswer.Idle(), hovered: Option.none(), pointer: Option.none(), room: { width: 0, height: 0, density: 1 }, terrain: Terrain.None() };
