import { pipe, Schema } from "effect";
import { Route } from "foldkit";
import { defineRouteUnion, literal } from "foldkit/route";
import { HeatmapQuery, HeatmapView } from "./page/heatmap/query.ts";

/** The page's URL as a value: `/?run=<id>&t=<seconds>` opens a run at a time, without `run` the run list; `/papercuts?decision=<kind>` lists the reports with one decision, and `/heatmap?...` is the heatmap as its query gives it. */
export const AppRoute = defineRouteUnion({
	Run: { run: Schema.Option(Schema.String), t: Schema.Option(Schema.Finite) },
	Papercuts: { decision: Schema.Option(Schema.String) },
	Heatmap: HeatmapView.fields,
	NotFound: { path: Schema.String },
});

export type AppRoute = typeof AppRoute.Type;

export const runRouter = pipe(
	Route.root,
	Route.query(Schema.Struct({ run: Schema.OptionFromOptional(Schema.String), t: Schema.OptionFromOptional(Schema.FiniteFromString) })),
	Route.mapTo(AppRoute.Run),
);

export const papercutsRouter = pipe(literal("papercuts"), Route.query(Schema.Struct({ decision: Schema.OptionFromOptional(Schema.String) })), Route.mapTo(AppRoute.Papercuts));

export const heatmapRouter = pipe(literal("heatmap"), Route.query(HeatmapQuery), Route.mapTo(AppRoute.Heatmap));

export const urlToAppRoute = Route.parseUrlWithFallback(Route.oneOf(runRouter, papercutsRouter, heatmapRouter), AppRoute.NotFound);
