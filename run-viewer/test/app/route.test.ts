import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Option } from "effect";
import { fromString } from "foldkit/url";
import { firstView, type HeatmapView } from "../../src/app/page/heatmap/query.ts";
import { AppRoute, heatmapRouter, papercutsRouter, runRouter, urlToAppRoute } from "../../src/app/route.ts";

const parsed = (path: string): AppRoute => urlToAppRoute(Option.getOrThrow(fromString(`http://viewer.test${path}`)));

test("a run page link opens the same run at the same time", () => {
	hegel.test((tc) => {
		const run = tc.draw(gs.optional(gs.text({ minSize: 1 })));
		const t = tc.draw(gs.optional(gs.floats({ minValue: 0, maxValue: 1e7, allowNan: false, allowInfinity: false })));
		const route = AppRoute.Run({ run: Option.fromNullOr(run), t: Option.fromNullOr(t) });

		expect(parsed(runRouter({ run: route.run, t: route.t }))).toEqual(route);
	});
});

test("a heatmap link opens the same world, filters and view", () => {
	hegel.test((tc) => {
		const chosen = () => Option.fromNullOr(tc.draw(gs.optional(gs.text({ minSize: 1 }))));

		const ids = () =>
			tc.draw(
				gs.arrays(
					gs.text({ minSize: 1 }).filter((id) => !id.includes(",")),
					{ maxSize: 4 },
				),
			);

		const view: HeatmapView = {
			world: chosen(),
			task: chosen(),
			scene: chosen(),
			agent: chosen(),
			frame: chosen(),
			since: chosen(),
			until: chosen(),
			metric: tc.draw(gs.sampledFrom(["dwellS", "visits"] as const)),
			paths: tc.draw(gs.booleans()),
			map: tc.draw(gs.booleans()),
			mapset: chosen(),
			opacity: tc.draw(gs.integers({ minValue: 0, maxValue: 100 })),
			hide: ids(),
			pin: ids(),
		};

		expect(parsed(heatmapRouter(view))).toEqual(AppRoute.Heatmap(view));
	});
});

test("a heatmap link from before worlds opens with its view, and a bare one with the defaults", () => {
	expect(parsed("/heatmap?task=T3&metric=visits&paths=on&map=off&opacity=40&hide=a,b")).toEqual(
		AppRoute.Heatmap({ ...firstView, task: Option.some("T3"), metric: "visits", paths: true, map: false, opacity: 40, hide: ["a", "b"] }),
	);
	expect(parsed(heatmapRouter(firstView))).toEqual(AppRoute.Heatmap(firstView));
	expect(heatmapRouter(firstView)).toBe("/heatmap");
});

test("a papercuts link opens the same cut", () => {
	hegel.test((tc) => {
		const route = AppRoute.Papercuts({ decision: Option.fromNullOr(tc.draw(gs.optional(gs.text({ minSize: 1 })))) });

		expect(parsed(papercutsRouter({ decision: route.decision }))).toEqual(route);
	});
});

test("the papercuts link is its own page, and any other path is not found", () => {
	expect(parsed(papercutsRouter({ decision: Option.none() }))).toEqual(AppRoute.Papercuts({ decision: Option.none() }));
	expect(parsed("/runs/x")._tag).toBe("NotFound");
});
