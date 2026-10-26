import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Option } from "effect";
import { fromString } from "foldkit/url";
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

test("the papercuts and heatmap links are their own pages, and any other path is not found", () => {
	expect(parsed(papercutsRouter())).toEqual(AppRoute.Papercuts());
	expect(parsed(heatmapRouter())).toEqual(AppRoute.Heatmap());
	expect(parsed("/runs/x")._tag).toBe("NotFound");
});
