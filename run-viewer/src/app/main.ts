import { Effect, Option, Queue, Schema, Stream } from "effect";
import { Command, Mount, Runtime, Subscription, Update } from "foldkit";
import type { Document, Html, HtmlBuilder } from "foldkit/html";
import { defineMessageUnion } from "foldkit/message";
import { load, pushUrl, UrlRequest } from "foldkit/navigation";
import { modifyFields } from "foldkit/struct";
import { toString as urlToString, Url } from "foldkit/url";
import { SetNames } from "../wire.ts";
import * as HeatmapPage from "./page/heatmap/main.ts";
import { firstView } from "./page/heatmap/query.ts";
import * as HeatmapPageView from "./page/heatmap/view.ts";
import * as PapercutsPage from "./page/papercuts/main.ts";
import * as PapercutsPageView from "./page/papercuts/view.ts";
import * as RunPage from "./page/run/main.ts";
import * as RunPageSubscription from "./page/run/subscription.ts";
import * as RunPageView from "./page/run/view.ts";
import { AppRoute, heatmapRouter, papercutsRouter, urlToAppRoute } from "./route.ts";

// MODEL

/** The app: where the URL points, the sets whose client screens can stream and those streaming, whether the tab is visible, and the run, papercuts and heatmap pages. */
export const Model = Schema.Struct({
	route: AppRoute,
	sets: SetNames,
	live: SetNames,
	visible: Schema.Boolean,
	runPage: RunPage.Model,
	papercutsPage: PapercutsPage.Model,
	heatmapPage: HeatmapPage.Model,
});

export type Model = typeof Model.Type;

// MESSAGE

export const Message = defineMessageUnion({
	ClickedLink: { request: UrlRequest },
	ChangedUrl: { url: Url },
	CompletedNavigation: {},
	LoadedSets: { sets: SetNames },
	FailedSets: { error: Schema.String },
	ToggledLive: { set: Schema.String },
	ChangedVisibility: { visible: Schema.Boolean },
	CompletedLiveStream: {},
	GotRunPageMessage: { message: RunPage.Message },
	GotHeatmapPageMessage: { message: HeatmapPage.Message },
	GotPapercutsPageMessage: { message: PapercutsPage.Message },
});

export type Message = typeof Message.Type;

// COMMAND

const Navigate = Command.define("Navigate", {
	args: { url: Schema.String },
	messages: [Message.CompletedNavigation],
	execute: ({ url }) => pushUrl(url).pipe(Effect.as(Message.CompletedNavigation())),
});

const LoadPage = Command.define("LoadPage", {
	args: { href: Schema.String },
	messages: [Message.CompletedNavigation],
	execute: ({ href }) => load(href).pipe(Effect.as(Message.CompletedNavigation())),
});

export const LoadSets = Command.define("LoadSets", {
	messages: [Message.LoadedSets, Message.FailedSets],
	execute: Effect.tryPromise(() => fetch("/api/sets").then((response) => response.text())).pipe(
		Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(SetNames))),
		Effect.map((sets) => Message.LoadedSets({ sets })),
		Effect.catch((error) => Effect.succeed(Message.FailedSets({ error: String(error) }))),
	),
});

// MOUNT

/** A set's client screen as MJPEG. The stream is asked for only while the element is on the page; taking it off clears the source first, so the server's poller of that set stops. */
export const StreamLive = Mount.define("StreamLive", {
	args: { url: Schema.String },
	messages: [Message.CompletedLiveStream],
	execute: ({ element, url }) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				element.setAttribute("src", url);

				return element;
			}),
			(shown) => Effect.sync(() => shown.removeAttribute("src")),
		).pipe(Effect.as(Message.CompletedLiveStream())),
});

// UPDATE

type Return = Update.Return<Model, Message>;

const foldRunPage = Update.foldChild({
	update: RunPage.update,
	read: (model: Model) => Option.some(model.runPage),
	write: (model, runPage) => modifyFields(model, { runPage: () => runPage }),
	toParentMessage: (message) => Message.GotRunPageMessage({ message }),
});

const enterRunPage = Update.foldChild({
	update: RunPage.enter,
	read: (model: Model) => Option.some(model.runPage),
	write: (model, runPage) => modifyFields(model, { runPage: () => runPage }),
	toParentMessage: (message) => Message.GotRunPageMessage({ message }),
});

const foldHeatmapPage = Update.foldChild({
	update: HeatmapPage.update,
	read: (model: Model) => Option.some(model.heatmapPage),
	write: (model, heatmapPage) => modifyFields(model, { heatmapPage: () => heatmapPage }),
	toParentMessage: (message) => Message.GotHeatmapPageMessage({ message }),
});

const enterHeatmapPage = Update.foldChild({
	update: HeatmapPage.enter,
	read: (model: Model) => Option.some(model.heatmapPage),
	write: (model, heatmapPage) => modifyFields(model, { heatmapPage: () => heatmapPage }),
	toParentMessage: (message) => Message.GotHeatmapPageMessage({ message }),
});

const enterPapercutsPage = Update.foldChild({
	update: PapercutsPage.enter,
	read: (model: Model) => Option.some(model.papercutsPage),
	write: (model, papercutsPage) => modifyFields(model, { papercutsPage: () => papercutsPage }),
	toParentMessage: (message) => Message.GotPapercutsPageMessage({ message }),
});

const foldPapercutsPage = Update.foldChild({
	update: PapercutsPage.update,
	read: (model: Model) => Option.some(model.papercutsPage),
	write: (model, papercutsPage) => modifyFields(model, { papercutsPage: () => papercutsPage }),
	toParentMessage: (message) => Message.GotPapercutsPageMessage({ message }),
});

/** Arriving at a route: the run, papercuts and heatmap pages open what the URL names. */
const enter = (model: Model, route: AppRoute): Return => {
	const routed = modifyFields(model, { route: () => route });

	return AppRoute.match<Return>(route, {
		Run: (wanted) => enterRunPage(routed, wanted),
		Papercuts: (wanted) => enterPapercutsPage(routed, wanted),
		Heatmap: ({ _tag, ...view }) => enterHeatmapPage(routed, view),
		NotFound: () => ({ model: routed }),
	});
};

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		ClickedLink: ({ request }) =>
			UrlRequest.match<Return>(request, {
				Internal: ({ url }) => ({ model, commands: [Navigate({ url: urlToString(url) })] }),
				External: ({ href }) => ({ model, commands: [LoadPage({ href })] }),
			}),
		ChangedUrl: ({ url }) => enter(model, urlToAppRoute(url)),
		CompletedNavigation: () => ({ model }),
		LoadedSets: ({ sets }) => ({ model: modifyFields(model, { sets: () => sets }) }),
		FailedSets: () => ({ model }),
		ToggledLive: ({ set }) => ({ model: modifyFields(model, { live: (live) => (live.includes(set) ? live.filter((shown) => shown !== set) : [...live, set]) }) }),
		ChangedVisibility: ({ visible }) => ({ model: modifyFields(model, { visible: () => visible }) }),
		CompletedLiveStream: () => ({ model }),
		GotRunPageMessage: ({ message: pageMessage }) => foldRunPage(model, pageMessage),
		GotHeatmapPageMessage: ({ message: pageMessage }) => foldHeatmapPage(model, pageMessage),
		GotPapercutsPageMessage: ({ message: pageMessage }) => foldPapercutsPage(model, pageMessage),
	});

// INIT

export const init: Runtime.RoutingApplicationInit<Model, Message> = (url) => {
	const first = enter(
		{ route: AppRoute.NotFound({ path: "" }), sets: [], live: [], visible: true, runPage: RunPage.init, papercutsPage: PapercutsPage.init, heatmapPage: HeatmapPage.init },
		urlToAppRoute(url),
	);

	return { model: first.model, commands: [...(first.commands ?? []), LoadSets()] };
};

// SUBSCRIPTION

const visibility = Stream.callback<Message>((queue) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const listener = (): void => {
				Queue.offerUnsafe(queue, Message.ChangedVisibility({ visible: !document.hidden }));
			};

			document.addEventListener("visibilitychange", listener);

			return listener;
		}),
		(listener) => Effect.sync(() => document.removeEventListener("visibilitychange", listener)),
	).pipe(Effect.andThen(Effect.never)),
);

const shellSubscriptions = Subscription.make<Model, Message>()((entry) => ({ visibility: entry({}, { modelToDependencies: () => ({}), dependenciesToStream: () => visibility }) }));

const runPageSubscriptions = Subscription.lift(RunPageSubscription.subscriptions)<Model, Message>({
	read: (model) => Option.some(model.runPage),
	toParentMessage: (message) => Message.GotRunPageMessage({ message }),
});

export const subscriptions = Subscription.aggregate(shellSubscriptions, runPageSubscriptions);

// VIEW

const liveUrl = (set: string): string => `/api/sets/${encodeURIComponent(set)}/live`;

const navView = (h: HtmlBuilder<Message>, model: Model): Html =>
	h.nav(
		[h.Class("nav")],
		[
			h.a([h.Class("button"), h.Href(papercutsRouter({ decision: Option.none() })), h.Title("Every papercut report, with its decision")], ["Papercuts"]),
			h.a([h.Class("button"), h.Href(heatmapRouter(firstView)), h.Title("Heatmaps of the player's positions over many runs")], ["Heatmap"]),
			...(model.sets.length > 0
				? [
						h.span(
							[h.Class("sets")],
							[
								"LIVE",
								...model.sets.map((set) =>
									h.keyed("button")(set, [h.Class(model.live.includes(set) ? "on" : ""), h.Title(`Stream ${set}'s client screen`), h.OnClick(Message.ToggledLive({ set }))], [set]),
								),
							],
						),
					]
				: []),
		],
	);

/** The live client screens that are on. Not part of any run: nothing is written, and the agent never sees them. A hidden tab streams none. */
const livesView = (h: HtmlBuilder<Message>, model: Model): Html =>
	h.div(
		[h.Class("lives")],
		model.visible
			? model.live.map((set) =>
					h.keyed("figure")(set, [], [h.img([h.Alt(`${set}'s client screen`), h.OnMount(StreamLive({ url: liveUrl(set) }))]), h.figcaption([], [`LIVE · ${set} · NOT SEEN BY THE AGENT`])]),
				)
			: [],
	);

const titleOf = (model: Model): string =>
	AppRoute.match(model.route, {
		Papercuts: () => "Papercuts · run viewer",
		Run: () => RunPage.title(model.runPage),
		Heatmap: () => "Heatmap · run viewer",
		NotFound: () => RunPage.title(model.runPage),
	});

const runPageView = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.submodel({
		slotId: "run-page",
		view: RunPageView.view,
		model: model.runPage,
		viewInputs: { nav: () => navView(h, model), lives: () => livesView(h, model) },
		toParentMessage: (message) => Message.GotRunPageMessage({ message }),
	});

const papercutsPageView = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.submodel({
		slotId: "papercuts-page",
		view: PapercutsPageView.view,
		model: model.papercutsPage,
		viewInputs: { nav: () => navView(h, model), lives: () => livesView(h, model) },
		toParentMessage: (message) => Message.GotPapercutsPageMessage({ message }),
	});

const heatmapPageView = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.submodel({
		slotId: "heatmap-page",
		view: HeatmapPageView.view,
		model: model.heatmapPage,
		viewInputs: { nav: () => navView(h, model), lives: () => livesView(h, model) },
		toParentMessage: (message) => Message.GotHeatmapPageMessage({ message }),
	});

export const view = (model: Model, h: HtmlBuilder<Message>): Document => ({
	title: titleOf(model),
	body: AppRoute.match(model.route, {
		Run: () => runPageView(model, h),
		Papercuts: () => papercutsPageView(model, h),
		Heatmap: () => heatmapPageView(model, h),
		NotFound: () => runPageView(model, h),
	}),
});
