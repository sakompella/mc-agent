import { pipe, Schema } from "effect";
import { Route } from "foldkit";
import { defineRouteUnion, literal } from "foldkit/route";

/** The page's URL as a value: `/?run=<id>&t=<seconds>` opens a run at a time, without `run` the run list; `/papercuts` and `/heatmap` are their own pages. */
export const AppRoute = defineRouteUnion({
	Run: { run: Schema.Option(Schema.String), t: Schema.Option(Schema.Finite) },
	Papercuts: {},
	Heatmap: {},
	NotFound: { path: Schema.String },
});

export type AppRoute = typeof AppRoute.Type;

export const runRouter = pipe(
	Route.root,
	Route.query(Schema.Struct({ run: Schema.OptionFromOptional(Schema.String), t: Schema.OptionFromOptional(Schema.FiniteFromString) })),
	Route.mapTo(AppRoute.Run),
);

export const papercutsRouter = pipe(literal("papercuts"), Route.mapTo(AppRoute.Papercuts));

export const heatmapRouter = pipe(literal("heatmap"), Route.mapTo(AppRoute.Heatmap));

export const urlToAppRoute = Route.parseUrlWithFallback(Route.oneOf(runRouter, papercutsRouter, heatmapRouter), AppRoute.NotFound);
