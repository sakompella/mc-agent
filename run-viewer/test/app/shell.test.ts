import { expect, test } from "bun:test";
import { Option } from "effect";
import { Scene } from "foldkit/test";
import { type Model as RunPageModel, init as runPageInit, Message as RunPageMessage, ScrubTimeline, Shown, update as runPageUpdate } from "../../src/app/page/run/main.ts";
import { init as heatmapPageInit } from "../../src/app/page/heatmap/main.ts";
import { Message, type Model, StreamLive, update, view } from "../../src/app/main.ts";
import { init as papercutsPageInit } from "../../src/app/page/papercuts/main.ts";
import { AppRoute } from "../../src/app/route.ts";
import type { Run, Summaries } from "../../src/wire.ts";

const START = 1_800_000_000_000;

const run: Run = {
	id: "replay",
	startedAt: START,
	endedAt: START + 60_000,
	status: "finished",
	objective: "Ring the bell.",
	model: null,
	set: "lamo_b",
	frameSize: null,
	evaluator: null,
	latency: {},
	moments: [
		{ kind: "words", at: START + 1000, text: "Looking around.", thinking: "" },
		{ kind: "bash", at: START + 2000, end: START + 3000, id: 1, command: "ls", mode: "run", span: "span-1", status: "exit 0", tail: "", output: "" },
		{ kind: "execution", at: START + 2500, end: START + 2800, execution: "x-1", program: "look.ts", source: null, claimedParent: "span-1", bash: 1, spendUsd: null },
		{ kind: "look", at: START + 2600, image: "frame-1", via: "screenshot", label: "frame-1", call: null },
	],
};

const failing: Summaries = {
	state: "on",
	model: "luna",
	spend: { calls: 1, inputTokens: 900, outputTokens: 0 },
	capTokens: 400_000,
	pending: 7,
	error: "429 Too Many Requests",
	calls: [],
	stories: [],
	storyProgress: { answered: 0, total: 0 },
};

const page = [RunPageMessage.LoadedRun({ run, etag: Option.none() }), RunPageMessage.LoadedSummaries({ id: run.id, summaries: failing })].reduce<RunPageModel>(
	(model, message) => runPageUpdate(model, message).model,
	{ ...runPageInit, shown: Shown.Opening({ id: run.id, t: Option.none() }) },
);

const shell: Model = {
	route: AppRoute.Run({ run: Option.some(run.id), t: Option.none() }),
	sets: ["lamo", "lamo_b"],
	live: [],
	visible: true,
	runPage: page,
	papercutsPage: papercutsPageInit,
	heatmapPage: heatmapPageInit,
};

/** The timeline's scrubber mounts with the page; a press at its left end leaves the playhead at the start. */
const scrubberMounted = Scene.Mount.resolve(ScrubTimeline, RunPageMessage.ScrubbedTo({ fraction: 0 }));

const textIn = (html: Parameters<typeof Scene.textContent>[0], selector: string): string => Option.match(Scene.find(html, selector), { onNone: () => "", onSome: Scene.textContent });

test("the Story tab says the last summary call failed and how many are still to come", () => {
	Scene.scene(
		{ update, view },
		Scene.given(shell),
		scrubberMounted,
		Scene.click(Scene.role("tab", { name: /story/i })),
		Scene.tap(({ html }) => expect(textIn(html, ".pane")).toContain("The last summary call failed: 429 Too Many Requests. 7 to come.")),
	);
});

test("the Story tab shows only a count while its windows are being summarized", () => {
	const summarizing: Summaries = { ...failing, error: null, pending: 27, storyProgress: { answered: 3, total: 30 } };
	const storyPage = runPageUpdate(page, RunPageMessage.LoadedSummaries({ id: run.id, summaries: summarizing })).model;

	Scene.scene(
		{ update, view },
		Scene.given({ ...shell, runPage: storyPage }),
		scrubberMounted,
		Scene.click(Scene.role("tab", { name: /story/i })),
		Scene.tap(({ html }) => {
			expect(textIn(html, ".pane")).toBe("Summarizing the story: 3 of 30.");
			expect(Option.isNone(Scene.find(html, ".pane .sum"))).toBe(true);
		}),
	);
});

test("a story paragraph links its time range to the timeline and none of the tool calls it covers", () => {
	const told: Summaries = {
		...failing,
		error: null,
		pending: 0,
		stories: [{ start: START, end: START + 60_000, text: "It looked around and listed the files." }],
		storyProgress: { answered: 1, total: 1 },
	};

	const storyPage = runPageUpdate(page, RunPageMessage.LoadedSummaries({ id: run.id, summaries: told })).model;

	Scene.scene(
		{ update, view },
		Scene.given({ ...shell, runPage: storyPage }),
		scrubberMounted,
		Scene.click(Scene.role("tab", { name: /story/i })),
		Scene.tap(({ html }) => {
			expect(textIn(html, ".pane")).toContain("It looked around and listed the files.");
			expect(textIn(html, ".pane")).toContain("0:00–1:00");
			expect(Option.isNone(Scene.find(html, ".pane .chip"))).toBe(true);
		}),
	);
});

test("the Steps tab renders a thought's Markdown as nodes and shows raw HTML as text", () => {
	const thinking = "I will **check** the `door`:\n\n- first\n- second\n\n<script>alert(1)</script>";
	const thinker: Run = { ...run, moments: [{ kind: "words", at: START + 1000, text: "", thinking }] };
	const thinkerPage = runPageUpdate(page, RunPageMessage.LoadedRun({ run: thinker, etag: Option.none() })).model;

	Scene.scene(
		{ update, view },
		Scene.given({ ...shell, runPage: thinkerPage }),
		scrubberMounted,
		Scene.tap(({ html }) => {
			expect(textIn(html, ".th strong")).toBe("check");
			expect(textIn(html, ".th code")).toBe("door");
			expect(textIn(html, ".th li")).toBe("first");
			expect(textIn(html, ".th")).toContain("<script>alert(1)</script>");
			expect(Option.isNone(Scene.find(html, ".th script"))).toBe(true);
		}),
	);
});

test("a set's live screen streams only while its button is on", () => {
	Scene.scene(
		{ update, view },
		Scene.given(shell),
		scrubberMounted,
		Scene.click(Scene.role("button", { name: "lamo_b" })),
		Scene.Mount.resolve(StreamLive, Message.CompletedLiveStream()),
		Scene.tap(({ html }) => expect(textIn(html, ".lives")).toContain("LIVE · lamo_b · NOT SEEN BY THE AGENT")),
		Scene.click(Scene.role("button", { name: "lamo_b" })),
		Scene.Mount.expectEnded(StreamLive),
		Scene.tap(({ html }) => expect(textIn(html, ".lives")).toBe("")),
	);
});
