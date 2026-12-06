import { expect, test } from "bun:test";
import { Option } from "effect";
import { Scene } from "foldkit/test";
import { type Model as RunPageModel, init as runPageInit, Message as RunPageMessage, Shown, update as runPageUpdate } from "../../src/app/page/run/main.ts";
import { ScrubTimeline } from "../../src/app/page/run/mount.ts";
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
	segment: null,
	nextSegment: null,
	evaluator: null,
	latency: {},
	resources: [],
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

const gistedRun: Run = {
	...run,
	moments: [
		{ kind: "tool", id: "bash-1", at: START + 1000, end: START + 2000, name: "bash", args: { command: "ls" }, ok: true, result: "a" },
		{
			kind: "tool",
			id: "read-1",
			at: START + 2000,
			end: START + 2100,
			name: "read",
			args: { path: "/work/frame.png" },
			ok: true,
			result: "<harness>\n[info] Read image file [image/png].\n</harness>",
		},
		{ kind: "look", at: START + 2100, image: "frame-9", via: "read", label: "/work/frame.png", call: "read-1" },
		{ kind: "tool", id: "read-2", at: START + 3000, end: START + 3100, name: "read", args: { path: "/work/notes.md" }, ok: true, result: "the notes" },
	],
};

const gisted = (open: ReadonlyArray<string>): Model => {
	const calls = [{ call: "bash-1", text: "It listed the files." }];
	const summaries: Summaries = { ...failing, calls };

	const stepsPage = [
		RunPageMessage.LoadedRun({ run: gistedRun, etag: Option.none() }),
		RunPageMessage.LoadedSummaries({ id: gistedRun.id, summaries }),
		...open.map((key) => RunPageMessage.ToggledStep({ key, open: true })),
	].reduce<RunPageModel>((model, message) => runPageUpdate(model, message).model, page);

	return { ...shell, runPage: stepsPage };
};

test("the Steps tab shows a call's summary line without the model that wrote it", () => {
	Scene.scene(
		{ update, view },
		Scene.given(gisted([])),
		scrubberMounted,
		Scene.tap(({ html }) => expect(textIn(html, ".gist")).toBe("It listed the files.")),
	);
});

test("an unfolded read of an image shows the image, not its result text or its arguments, and a read of text keeps them", () => {
	Scene.scene(
		{ update, view },
		Scene.given(gisted(["call:read-1", "call:read-2"])),
		scrubberMounted,
		Scene.tap(({ html }) => {
			const image = Option.getOrThrow(Scene.find(html, "img.seen"));
			expect(Scene.attr(image, "src")).toEqual(Option.some("/api/runs/replay/frames/frame-9"));
			expect(Scene.findAll(html, ".body.expanded")).toHaveLength(2);
			expect(Scene.findAll(html, "img.seen")).toHaveLength(1);
			expect(Scene.findAll(html, ".body.expanded .lbl").map(Scene.textContent)).toEqual(["RESULT"]);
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

const spending: Run = {
	...run,
	endedAt: START + 200_000,
	moments: [
		{ kind: "turn", at: START + 10_000, end: START + 12_000, model: null, tokens: {}, cost: 0.1, playedMs: 12_000, error: null, task: null },
		{ kind: "turn", at: START + 100_000, end: START + 102_000, model: null, tokens: {}, cost: 0.2, playedMs: 42_000, error: null, task: null },
	],
};

const statsAt = (shown: Run, seconds: number): string => {
	const opened = [RunPageMessage.LoadedRun({ run: shown, etag: Option.none() })].reduce<RunPageModel>((model, message) => runPageUpdate(model, message).model, {
		...runPageInit,
		shown: Shown.Opening({ id: shown.id, t: Option.some(seconds) }),
	});

	let stats = "";

	Scene.scene(
		{ update, view },
		Scene.given({ ...shell, runPage: opened }),
		Scene.Mount.resolve(ScrubTimeline, RunPageMessage.ScrolledWindow({ by: 0 })),
		Scene.tap(({ html }) => (stats = textIn(html, ".stats"))),
	);

	return stats;
};

test("the stats show the spend per minute of play up to the playhead, leaving out the minute a rate-limit pause took", () => {
	expect(statsAt(spending, 11)).toContain("spend/play-min $0.50");
	expect(statsAt(spending, 101)).toContain("spend/play-min $0.43");
	expect(statsAt(spending, 5)).not.toContain("spend/play-min");
});

test("a run whose turns record no play time shows its spend and no spend per play-minute", () => {
	const unrecorded: Run = { ...spending, moments: spending.moments.map((moment) => (moment.kind === "turn" ? { ...moment, playedMs: null } : moment)) };

	expect(statsAt(unrecorded, 101)).toContain("spend $0.30");
	expect(statsAt(unrecorded, 101)).not.toContain("spend/play-min");
});

test("once a turn's cost is unknown, the stats show the spend as unknown and no spend per play-minute", () => {
	const unpriced: Run = { ...spending, moments: spending.moments.map((moment, index) => (moment.kind === "turn" && index === 1 ? { ...moment, cost: null } : moment)) };

	expect(statsAt(unpriced, 11)).toContain("spend $0.10");
	expect(statsAt(unpriced, 101)).toContain("spend unknown");
	expect(statsAt(unpriced, 101)).not.toContain("spend/play-min");
});
