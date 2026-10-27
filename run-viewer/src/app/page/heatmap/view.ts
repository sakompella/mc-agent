import { Match, Option } from "effect";
import { AsyncData, Canvas } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { defineView } from "foldkit/submodel";
import { runRouter } from "../../route.ts";
import { grid, place, type Placement } from "../../../view/arena-map.ts";
import { column, outcome, type Tally, tally } from "../../../view/heat.ts";
import type { Heatmap, HeatRun, HeatWorld, World } from "../../../wire.ts";
import { heatDrawing, ramp } from "./map.ts";
import { type Facet, groundOf, mapSetOf, MeasureMap, Message, type Model, shownWorld, Terrain } from "./main.ts";
import type { HeatmapView } from "./query.ts";

type H = HtmlBuilder<Message>;

/** What the app shell puts on the page: its links and set toggles in the header, and the live client screens. */
export interface ViewInputs {
	readonly nav: () => Html;
	readonly lives: () => Html;
}

export const worldLabel = (world: World): string =>
	Match.value(world).pipe(Match.discriminatorsExhaustive("kind")({ arena: () => "arena", template: ({ name, seed }) => `${name} · seed ${seed}`, unrecorded: () => "world not recorded" }));

/** A run id's start, `MM-DD HH:MM`, or only its day when the id has no time (`20261026-freeplay-opus-long`). */
const startOf = (id: string): string => {
	const day = `${id.slice(4, 6)}-${id.slice(6, 8)}`;

	return /^\d{8}-\d{6}/.test(id) ? `${day} ${id.slice(9, 11)}:${id.slice(11, 13)}` : day;
};

const newestOf = (world: HeatWorld): string => Object.values(world.newest).reduce((newest, id) => (id > newest ? id : newest), "");

// CONTROLS

const option = (h: H, value: string, text: string, selected: boolean): Html => h.keyed("option")(value, [h.Value(value), h.Selected(selected)], [text]);

/** A facet's select: every value the world's runs have, and the one the URL names even when none has it. */
const facetView = (h: H, view: HeatmapView, heat: Heatmap, facet: "task" | "scene" | "agent" | "frame"): Html => {
	const chosen = view[facet];
	const values = [...new Set([...heat.options[facet], ...Option.toArray(chosen)])];

	return h.label(
		[],
		[
			`${facet} `,
			h.select(
				[h.OnChange((value) => Message.ChoseFacet({ facet, value }))],
				[option(h, "", "all", Option.isNone(chosen)), ...values.map((value) => option(h, value, value, Option.contains(chosen, value)))],
			),
		],
	);
};

const dateView = (h: H, view: HeatmapView, facet: Extract<Facet, "since" | "until">, label: string): Html =>
	h.label([], [`${label} `, h.input([h.Type("date"), h.Value(Option.getOrElse(view[facet], () => "")), h.OnChange((value) => Message.ChoseFacet({ facet, value }))])]);

const controlsView = (h: H, view: HeatmapView, heat: Heatmap): Html => {
	const shown = shownWorld(view, heat);
	const worlds = heat.worlds.toSorted((a, b) => (newestOf(a) < newestOf(b) ? 1 : -1));
	const sets = Option.match(shown, { onNone: () => [], onSome: ({ key }) => Object.keys(heat.worlds.find((world) => world.key === key)?.newest ?? {}).toSorted() });
	const mapSet = mapSetOf(view, heat);

	return h.div(
		[h.Class("filters")],
		[
			h.label(
				[h.Class("world"), h.Title("The world the runs played in: the arena, or a template put back into the task world")],
				[
					"world ",
					h.select(
						[h.OnChange((world) => Message.ChoseWorld({ world }))],
						worlds.map((world) =>
							option(
								h,
								world.key,
								`${worldLabel(world.world)} (${world.runs})`,
								Option.exists(shown, ({ key }) => key === world.key),
							),
						),
					),
				],
			),
			facetView(h, view, heat, "task"),
			facetView(h, view, heat, "scene"),
			facetView(h, view, heat, "agent"),
			facetView(h, view, heat, "frame"),
			dateView(h, view, "since", "from"),
			dateView(h, view, "until", "to"),
			h.label(
				[],
				[
					"show ",
					h.select(
						[h.OnChange((value) => Message.ChoseMetric({ metric: value === "visits" ? "visits" : "dwellS" }))],
						[option(h, "dwellS", "dwell", view.metric === "dwellS"), option(h, "visits", "visits", view.metric === "visits")],
					),
				],
			),
			h.label([], [h.input([h.Type("checkbox"), h.Checked(view.paths), h.OnClick(Message.ToggledPaths())]), " every path"]),
			h.label(
				[h.Title("BlueMap's render of the set's world as it is now")],
				[
					h.input([h.Type("checkbox"), h.Checked(view.map), h.OnClick(Message.ToggledMap())]),
					" map of ",
					h.select(
						[h.OnChange((set) => Message.ChoseMapSet({ set }))],
						sets.map((set) => option(h, set, set, Option.contains(mapSet, set))),
					),
				],
			),
			h.label([], ["opacity ", h.input([h.Type("range"), h.Min("0"), h.Max("100"), h.Value(String(view.opacity)), h.OnInput((value) => Message.ChoseOpacity({ opacity: Number(value) }))])]),
		],
	);
};

// MAP

const tipView = (h: H, map: Placement, counted: Tally<HeatRun>, at: { readonly x: number; readonly z: number }): Html => {
	const cell = counted.cells.get(column(at.x, at.z));

	const text =
		cell === undefined
			? `x ${at.x} z ${at.z} · never`
			: `x ${at.x} z ${at.z} · dwell ${cell.dwellS.toFixed(2)} s (${(cell.dwellS / Math.max(1, counted.shown.length)).toFixed(2)} s a run) · visits ${cell.visits}`;

	return h.div([h.Class("tip"), h.Style({ left: `${map.x(at.x + 1) + 8}px`, top: `${map.z(at.z + 1) + 4}px` })], [text]);
};

const terrainView = (h: H, model: Model, map: Placement): ReadonlyArray<Html> =>
	Terrain.match(model.terrain, {
		None: () => [],
		Loading: () => [],
		Missing: () => [],
		Shown: ({ ground, image }) => [
			h.img([
				h.Class("terrain"),
				h.Src(image),
				h.Alt(`BlueMap's render of ${ground.set}'s ${ground.map} map`),
				h.Style({
					left: `${map.x(ground.box.x0)}px`,
					top: `${map.z(ground.box.z0)}px`,
					width: `${map.cell * (ground.box.x1 - ground.box.x0)}px`,
					height: `${map.cell * (ground.box.z1 - ground.box.z0)}px`,
					opacity: String(model.view.opacity / 100),
				}),
			]),
		],
	});

/** The map: the grid, BlueMap's render under the heat when it is in, the heat and paths over it, and the column under the pointer. */
const mapView = (h: H, model: Model, counted: Tally<HeatRun>): Html => {
	const { room } = model;
	const map = place(counted.box, room.width, room.height);
	const size = { width: Math.round(room.width * room.density), height: Math.round(room.height * room.density) };
	const scaled = (drawing: Parameters<typeof Canvas.Group>[0]["shapes"]) => [Canvas.Group({ scale: { x: room.density, y: room.density }, "shapes": drawing })];
	const onGround = Terrain.match(model.terrain, { None: () => false, Loading: () => false, Missing: () => false, Shown: () => true });
	const marked = new Set([...model.view.pin, ...Option.toArray(model.hovered)]);

	const pointed = ({ x, y }: { readonly x: number; readonly y: number }) => {
		const block = map.toBlock(x / room.density, y / room.density);

		return Message.PointedAt({ column: { x: Math.floor(block.x), z: Math.floor(block.z) } });
	};

	return h.div(
		[h.Class("heatbox"), h.Style({ "--blocks": `${counted.box.x1 - counted.box.x0} / ${counted.box.z1 - counted.box.z0}` }), h.OnMount(MeasureMap()), h.OnMouseLeave(Message.LeftMap())],
		[
			Canvas.view({ ...size, className: "ground", "shapes": scaled(grid(map)) }, h),
			...terrainView(h, model, map),
			Canvas.view(
				{
					...size,
					className: "heat",
					"shapes": scaled(heatDrawing(map, { counted, metric: model.view.metric, alpha: onGround ? 0.8 : 1, paths: model.view.paths, marked })),
					onPointerMove: pointed,
					onPointerDown: pointed,
				},
				h,
			),
			...Option.toArray(Option.map(model.pointer, (at) => tipView(h, map, counted, at))),
		],
	);
};

/** What the map shows, the scale, and what is under the heat. */
const meaningView = (h: H, model: Model, heat: Heatmap, counted: Tally<HeatRun>): Html => {
	const runs = counted.shown.length;
	const every = [...new Set(counted.shown.map((run) => run.sampleS))].join(" or ");
	const max = counted.max[model.view.metric];

	const meaning =
		model.view.metric === "dwellS"
			? [
					h.b([], ["Dwell"]),
					`: seconds the player's feet were in each block column (x, z; height ignored), summed over the ${runs} runs shown. Counted from position samples every ${every} s of server time, each worth that long.`,
				]
			: [h.b([], ["Visits"]), `: times a run came into each block column (x, z; height ignored) from another one, summed over the ${runs} runs shown, from position samples every ${every} s.`];

	return h.div(
		[h.Class("meaning")],
		[
			...meaning,
			` ${counted.regions.length > 0 ? "Outlined: the arena region the evaluator restores. " : ""}Log colour scale. A run's path is its colour, from the dot to the square.`,
			groundNote(model, heat),
			h.div([h.Class("scale")], ["0 ", h.span([h.Class("bar"), h.Style({ background: ramp() })], []), ` ${model.view.metric === "dwellS" ? `${max.toFixed(1)} s` : String(max)}`]),
		],
	);
};

/** The template the set's task world was last put back from: the world of the newest run on that set in any template. */
const lastPutBack = (heat: Heatmap, set: string): Option.Option<HeatWorld> =>
	Option.fromUndefinedOr(
		heat.worlds.filter((world) => world.world.kind === "template" && world.newest[set] !== undefined).toSorted((a, b) => ((a.newest[set] ?? "") < (b.newest[set] ?? "") ? 1 : -1))[0],
	);

const groundNote = (model: Model, heat: Heatmap): string => {
	const ground = groundOf(model.view, heat);

	return Terrain.match(model.terrain, {
		None: () => (model.view.map && Option.isNone(ground) && heat.runs.length > 0 ? " No BlueMap map for a world its records do not name." : ""),
		Loading: ({ ground: { set, map } }) => ` Loading ${set}'s ${map} map.`,
		Missing: ({ ground: { set, map } }) => ` No BlueMap render of set ${set}'s ${map} map on this host.`,
		Shown: ({ ground: { set, map } }) => {
			if (map === "arena") return ` Under it, BlueMap's top-down render of set ${set}'s arena: as it is now, not as it was in these runs (the evaluator rebuilds the arena for each run).`;
			const here = Option.map(shownWorld(model.view, heat), ({ key }) => key);

			const from = Option.match(lastPutBack(heat, set), {
				onNone: () => "",
				onSome: (last) => (Option.contains(here, last.key) ? ", last put back from this template" : `, last put back from ${worldLabel(last.world)}, not this one, so the ground may not match`),
			});

			return ` Under it, BlueMap's top-down render of set ${set}'s task world as it is now${from}.`;
		},
	});
};

// RUNS

const runRow = (h: H, model: Model, counted: Tally<HeatRun>, run: HeatRun): Html => {
	const hidden = model.view.hide.includes(run.id);
	const pinned = model.view.pin.includes(run.id);

	return h.keyed("div")(
		run.id,
		[h.Class(["heatrun", ...(hidden ? ["off"] : []), ...(pinned ? ["pin"] : [])].join(" ")), h.Title(run.id), h.OnMouseEnter(Message.HoveredRun({ run: Option.some(run.id) }))],
		[
			h.button(
				[h.Class("pick"), h.Title(pinned ? "Stop drawing its path" : "Keep its path drawn"), h.OnClick(Message.ClickedRun({ run: run.id }))],
				[
					h.span([h.Class("sw"), h.Style({ background: counted.colours.get(run.id) ?? "" })], []),
					h.span(
						[h.Class("what")],
						[
							h.span([h.Class("task")], [run.task ?? "", " ", h.span([], [run.scene])]),
							h.span([h.Class("who")], [[run.agent, ...(run.label === null ? [] : [run.label]), run.set, worldLabel(run.world), startOf(run.id)].join(" · ")]),
						],
					),
					h.span([h.Class(run.done ? "out done" : "out")], [outcome(run)]),
				],
			),
			h.span(
				[h.Class("acts")],
				[
					h.button([h.Title("Show only this run, or all again"), h.OnClick(Message.ClickedOnly({ run: run.id }))], ["only"]),
					h.button([h.OnClick(Message.ClickedHide({ run: run.id }))], [hidden ? "show" : "hide"]),
					...(run.replay ? [h.a([h.Href(runRouter({ run: Option.some(run.id), t: Option.none() })), h.Title("Open this run's replay")], ["replay"])] : []),
				],
			),
		],
	);
};

const runsView = (h: H, model: Model, heat: Heatmap, counted: Tally<HeatRun>): Html => {
	const label = Option.match(shownWorld(model.view, heat), { onNone: () => "", onSome: ({ world }) => ` IN ${worldLabel(world)}` });
	const shown = counted.shown.length;

	return h.aside(
		[h.Class("heatruns"), h.OnMouseLeave(Message.HoveredRun({ run: Option.none() }))],
		[
			h.h4([], [`${counted.runs.length} RUNS${label}`, ...(shown < counted.runs.length ? [` · ${shown} SHOWN `, h.button([h.OnClick(Message.ClickedShowAll())], ["show all"])] : [])]),
			...(counted.runs.length === 0 ? [h.p([h.Class("none")], ["No runs in this world match the filters."])] : counted.runs.toReversed().map((run) => runRow(h, model, counted, run))),
		],
	);
};

// PAGE

const headerView = (h: H, inputs: ViewInputs): Html =>
	h.header(
		[h.Class("top")],
		[
			h.a([h.Class("button"), h.Href(runRouter({ run: Option.none(), t: Option.none() }))], ["Runs"]),
			h.span([h.Class("heattitle")], ["Heatmap of the player's positions"]),
			h.span([h.Class("tag")], ["EVALUATOR · NOT SEEN BY THE AGENT"]),
			inputs.nav(),
		],
	);

const loadedView = (h: H, model: Model, heat: Heatmap, inputs: ViewInputs): ReadonlyArray<Html> => {
	const counted = tally(heat.runs, new Set(model.view.hide));

	return [
		controlsView(h, model.view, heat),
		h.main([h.Class("heatmain")], [h.section([h.Class("heatstage")], [mapView(h, model, counted), meaningView(h, model, heat, counted)]), runsView(h, model, heat, counted)]),
		inputs.lives(),
	];
};

/** The heatmap page: the world and filters, the map with BlueMap's render under the heat, and the world's runs. */
export const view = defineView<Model, Message, ViewInputs>((model, inputs, h) =>
	h.div(
		[h.Class("page heatmap")],
		[
			headerView(h, inputs),
			...AsyncData.match(model.heat, {
				onIdle: () => [h.p([h.Class("none")], ["Loading the heatmap."])],
				onLoading: () => [h.p([h.Class("none")], ["Loading the heatmap."])],
				onRefreshing: (heat) => loadedView(h, model, heat, inputs),
				onFailure: (error) => [h.p([h.Class("err")], [`The heatmap did not load: ${error}`])],
				onStale: ({ data }) => loadedView(h, model, data, inputs),
				onSuccess: (heat) => loadedView(h, model, heat, inputs),
			}),
		],
	),
);
