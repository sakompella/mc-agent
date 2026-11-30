import { Option } from "effect";
import { AsyncData } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { runRouter } from "../../route.ts";
import { continuations, groupSegments } from "../../../view/segments.ts";
import type { RunSummary } from "../../../wire.ts";
import type { Message, Model } from "./main.ts";
import { clockText } from "./steps.ts";

/** The list of runs the page shows when no run is open, and as the picker over an open one. */

type H = HtmlBuilder<Message>;

const resultText = (summary: RunSummary): string => (summary.done === true ? `done ${clockText((summary.timeToDoneS ?? 0) * 1000)}` : (summary.end ?? summary.status));

const idText = (summary: RunSummary, later: number): string =>
	summary.segment === null ? (later > 0 ? `${summary.id} · ${later + 1} segments` : summary.id) : `segment ${summary.segment.index + 1} · ${summary.id}`;

const runRow = (h: H, summary: RunSummary, current: Option.Option<string>, later: number): Html =>
	h.keyed("a")(
		summary.id,
		[
			h.Class([Option.contains(current, summary.id) ? "run on" : "run", summary.segment === null ? "" : "segment"].join(" ").trim()),
			h.Href(runRouter({ run: Option.some(summary.id), t: Option.none() })),
		],
		[
			h.span([h.Class("started")], [new Date(summary.startedAt).toLocaleString()]),
			h.span([h.Class("id")], [idText(summary, later)]),
			h.span([h.Class("task")], [summary.task ?? summary.objective ?? ""]),
			h.span([h.Class("set")], [summary.set ?? ""]),
			h.span([h.Class("size")], [summary.frameSize === null ? "" : `${summary.frameSize.width}x${summary.frameSize.height}`]),
			summary.status === "running" ? h.span([h.Class("result lv")], ["LIVE"]) : h.span([h.Class("result")], [resultText(summary)]),
		],
	);

const runRows = (h: H, runs: ReadonlyArray<RunSummary>, current: Option.Option<string>): ReadonlyArray<Html> =>
	groupSegments(runs).map((summary) => runRow(h, summary, current, continuations(runs, summary.id)));

export const runListView = (h: H, model: Model, current: Option.Option<string>): Html =>
	h.div(
		[h.Class("runlist")],
		AsyncData.match(model.runs, {
			onIdle: () => [h.p([h.Class("none")], ["Loading the runs."])],
			onLoading: () => [h.p([h.Class("none")], ["Loading the runs."])],
			onRefreshing: (runs) => runRows(h, runs, current),
			onFailure: (error) => [h.p([h.Class("err")], [`The runs did not load: ${error}`])],
			onStale: ({ data }) => runRows(h, data, current),
			onSuccess: (runs) =>
				(runs.length > 0
					? [
							h.div(
								[h.Class("runhead")],
								["STARTED", "RUN", "TASK", "SET", "FRAME", "RESULT"].map((name) => h.keyed("span")(name, [], [name])),
							),
						]
					: [h.p([h.Class("none")], ["No runs yet."])]
				).concat(runRows(h, runs, current)),
		}),
	);
