import { expect, test } from "bun:test";
import { Option } from "effect";
import { Story } from "foldkit/test";
import { enter, type Ground, init, LoadTerrain, Message, type Model, Navigate, Terrain, update } from "../../src/app/page/heatmap/main.ts";
import { firstView } from "../../src/app/page/heatmap/query.ts";
import type { Heatmap, HeatRun } from "../../src/wire.ts";

const T9A = { kind: "template", name: "T9a", seed: "-17" } as const;

const run = (id: string, set: string): HeatRun => ({
	id,
	world: T9A,
	task: "T9a",
	scene: "bench/T9a",
	agent: "programming",
	label: null,
	set,
	frame: null,
	date: "2026-10-26",
	region: null,
	end: "time",
	done: false,
	timeToDoneS: null,
	runS: 900,
	replay: false,
	sampleS: 0.05,
	cells: [{ x: 3, z: -2, dwellS: 1.5, visits: 1 }],
	path: [[3.5, -1.5]],
});

const heat: Heatmap = {
	worlds: [
		{ key: "arena", world: { kind: "arena" }, runs: 1, newest: { lamo: "20261025-1" } },
		{ key: "template/T9a/-17", world: T9A, runs: 2, newest: { lamo: "20261026-1", lamo_b: "20261026-2" } },
	],
	world: "template/T9a/-17",
	runs: [run("20261026-1", "lamo"), run("20261026-2", "lamo_b")],
	options: { task: ["T9a"], scene: ["bench/T9a"], agent: ["programming"], frame: [] },
};

type Return = ReturnType<typeof update>;

const names = (step: Return): ReadonlyArray<string> => (step.commands ?? []).map((command) => command.name);

const loaded = (): Model => update(enter(init, firstView).model, Message.LoadedHeat({ asked: "", heat })).model;

const groundOf = (terrain: Terrain): Option.Option<Ground> =>
	Terrain.match(terrain, { None: () => Option.none(), Loading: ({ ground }) => Option.some(ground), Missing: ({ ground }) => Option.some(ground), Shown: ({ ground }) => Option.some(ground) });

test("the page asks the server for the world and filters its URL names, once", () => {
	const first = enter(init, firstView);

	expect(names(first)).toEqual(["LoadHeat"]);
	expect(names(enter(loaded(), { ...firstView, opacity: 30, paths: true, pin: ["20261026-1"] }))).not.toContain("LoadHeat");
	expect(enter(loaded(), { ...firstView, task: Option.some("T3") }).model.asked).toBe("task=T3");
});

test("an answer for a query no longer asked is dropped", () => {
	const asking = enter(enter(init, firstView).model, { ...firstView, task: Option.some("T3") }).model;

	expect(update(asking, Message.LoadedHeat({ asked: "", heat })).model.heat._tag).toBe("Loading");
});

test("a template world's ground is the task map of the set its newest run played on, and a set chosen in the URL wins", () => {
	expect(Option.map(groundOf(loaded().terrain), ({ set, map }) => `${set} ${map}`)).toEqual(Option.some("lamo_b task"));
	expect(Option.map(groundOf(enter(loaded(), { ...firstView, mapset: Option.some("lamo") }).model.terrain), ({ set }) => set)).toEqual(Option.some("lamo"));
	expect(groundOf(enter(loaded(), { ...firstView, map: false }).model.terrain)).toEqual(Option.none());
});

test("terrain that arrives after the view moved to another map is not shown", () => {
	const wanted = Option.getOrThrow(groundOf(loaded().terrain));
	const moved = enter(loaded(), { ...firstView, mapset: Option.some("lamo") }).model;

	Story.story(
		update,
		Story.given(moved),
		Story.message(Message.LoadedTerrain({ ground: wanted, image: "data:," })),
		Story.model((model) => expect(model.terrain._tag).toBe("Loading")),
	);
	expect(names(enter(loaded(), { ...firstView, mapset: Option.some("lamo") }))).toEqual([LoadTerrain.name]);
});

test("a control keeps the world the server chose in the URL, and choosing a world drops the last one's filters and runs", () => {
	Story.story(
		update,
		Story.given(loaded()),
		Story.message(Message.ToggledPaths()),
		Story.Command.expectHas(Navigate({ url: "/heatmap?world=template%2FT9a%2F-17&paths=on" })),
		Story.Command.resolve(Navigate, Message.CompletedNavigation()),
	);

	Story.story(
		update,
		Story.given(enter(loaded(), { ...firstView, task: Option.some("T9a"), hide: ["20261026-1"] }).model),
		Story.message(Message.ChoseWorld({ world: "arena" })),
		Story.Command.expectHas(Navigate({ url: "/heatmap?world=arena" })),
		Story.Command.resolve(Navigate, Message.CompletedNavigation()),
	);
});
