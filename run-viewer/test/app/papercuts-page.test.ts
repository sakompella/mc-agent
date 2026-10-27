import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Option } from "effect";
import { Scene, Story } from "foldkit/test";
import { type Model as AppModel, update as appUpdate, view as appView } from "../../src/app/main.ts";
import { bodyOf, type Choice, choiceOf, enter, init, LoadReports, Message, type Model, SaveDecision, select, ShowChoice, update, VERDICTS, type Verdict } from "../../src/app/page/papercuts/main.ts";
import { init as heatmapPageInit } from "../../src/app/page/heatmap/main.ts";
import { init as runPageInit } from "../../src/app/page/run/main.ts";
import { AppRoute } from "../../src/app/route.ts";
import type { Papercut } from "../../src/wire.ts";

const papercut = (id: string, decision: Verdict | null): Papercut => ({
	id,
	run: "run-1",
	at: 1_800_000_000_000,
	offsetS: 12,
	summary: `summary ${id}`,
	expected: "it works",
	happened: "it did not",
	reproduce: null,
	decision: decision && { report: id, decision, reason: "why", evidence: "what", commit: decision === "fixed" ? "abc1234" : null, at: "2026-10-26T00:00:00.000Z" },
});

const loaded = (reports: ReadonlyArray<Papercut>, decision: Option.Option<string> = Option.none()): Model => {
	const entered = enter(init, { decision });

	return update(entered.model, Message.LoadedReports({ reports })).model;
};

test("each cut keeps the reports with that decision, and together they keep every report once", () => {
	hegel.test((tc) => {
		const decisions = tc.draw(gs.arrays(gs.sampledFrom<Verdict | null>([null, ...VERDICTS]), { maxSize: 12 }));
		const items = decisions.map((decision, i) => papercut(`id${i}`, decision));
		const choices: ReadonlyArray<Choice> = [...VERDICTS, "undecided"];
		const cuts = choices.map((choice) => select(items, Option.some(choice)));

		expect(select(items, Option.none())).toEqual(items);
		expect(cuts.flat().toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(items.toSorted((a, b) => a.id.localeCompare(b.id)));

		for (const [i, choice] of choices.entries()) expect((cuts[i] ?? []).map((item) => item.decision?.decision ?? "undecided")).toEqual((cuts[i] ?? []).map(() => choice));
	});
});

test("a commit typed under fixed is sent only while the decision is fixed", () => {
	hegel.test((tc) => {
		const decision = tc.draw(gs.sampledFrom<Verdict>(VERDICTS));
		const commit = tc.draw(gs.text({ maxSize: 12 }));
		const body = bodyOf({ report: "id", decision, reason: "why", evidence: "what", commit, saving: false, error: Option.none() });

		expect("commit" in body).toBe(decision === "fixed");
		expect(body.decision).toBe(decision);
	});
});

test("a cut the URL names that is not a decision shows every report", () => {
	expect(choiceOf(Option.some("fixed"))).toEqual(Option.some("fixed"));
	expect(choiceOf(Option.some("nonsense"))).toEqual(Option.none());
	expect(choiceOf(Option.none())).toEqual(Option.none());
});

test("the page asks for the reports on arrival and keeps those on screen while it asks again", () => {
	Story.story(
		update,
		Story.given(init),
		Story.message(Message.LoadedReports({ reports: [papercut("a", null)] })),
		Story.model((model) => {
			const again = enter(model, { decision: Option.some("fixed") });

			expect(again.commands?.map((command) => command.name)).toEqual([LoadReports.name]);
			expect(again.model.choice).toEqual(Option.some("fixed"));
			expect(again.model.reports._tag).toBe("Refreshing");
		}),
	);
});

test("choosing a cut puts it in the URL, and choosing all takes it out", () => {
	Story.story(
		update,
		Story.given(init),
		Story.message(Message.ChoseDecision({ choice: Option.some("waiting") })),
		Story.Command.expectExact(ShowChoice({ url: "/papercuts?decision=waiting" })),
		Story.Command.resolve(ShowChoice, Message.CompletedUrlChange()),
		Story.message(Message.ChoseDecision({ choice: Option.none() })),
		Story.Command.expectExact(ShowChoice({ url: "/papercuts" })),
		Story.Command.resolve(ShowChoice, Message.CompletedUrlChange()),
	);
});

test("a decision the server refuses stays in the form with the reason, and a saved one closes it and reloads the reports", () => {
	Story.story(
		update,
		Story.given(loaded([papercut("a", null)])),
		Story.message(Message.OpenedDraft({ report: "a" })),
		Story.message(Message.ChoseVerdict({ decision: "fixed" })),
		Story.message(Message.TypedReason({ text: "retry" })),
		Story.message(Message.TypedEvidence({ text: "test passes" })),
		Story.message(Message.TypedCommit({ text: "abc1234" })),
		Story.message(Message.SubmittedDraft()),
		Story.Command.expectExact(SaveDecision({ body: { report: "a", decision: "fixed", reason: "retry", evidence: "test passes", commit: "abc1234" } })),
		Story.Command.resolve(SaveDecision, Message.FailedDecision({ report: "a", error: "a fixed report names its commit" })),
		Story.model((model) =>
			expect(Option.map(model.draft, (draft) => [draft.saving, draft.error, draft.reason])).toEqual(Option.some([false, Option.some("a fixed report names its commit"), "retry"])),
		),
		Story.message(Message.SubmittedDraft()),
		Story.Command.resolve(SaveDecision, Message.SavedDecision({ report: "a" })),
		Story.Command.expectExact(LoadReports()),
		Story.Command.resolve(LoadReports, Message.LoadedReports({ reports: [papercut("a", "fixed")] })),
		Story.model((model) => expect(Option.isNone(model.draft)).toBe(true)),
	);
});

test("a form whose save is pending cannot be closed, reopened or replaced, so its answer finds it", () => {
	const sent: ReadonlyArray<Message> = [
		Message.OpenedDraft({ report: "a" }),
		Message.TypedReason({ text: "r" }),
		Message.TypedEvidence({ text: "e" }),
		Message.SubmittedDraft(),
		Message.ClosedDraft(),
		Message.OpenedDraft({ report: "a" }),
		Message.OpenedDraft({ report: "b" }),
	];

	const pending = sent.reduce((model, message) => update(model, message).model, loaded([papercut("a", null), papercut("b", null)]));

	const draft = (model: Model) => Option.map(model.draft, (open) => [open.report, open.reason, open.saving]);

	expect(draft(pending)).toEqual(Option.some(["a", "r", true]));
	expect(draft(update(pending, Message.SavedDecision({ report: "a" })).model)).toEqual(Option.none());
	expect(draft(update(pending, Message.FailedDecision({ report: "a", error: "no" })).model)).toEqual(Option.some(["a", "r", false]));
	expect(draft(update(update(pending, Message.FailedDecision({ report: "a", error: "no" })).model, Message.ClosedDraft()).model)).toEqual(Option.none());
});

const shell = (page: Model): AppModel => ({
	route: AppRoute.Papercuts({ decision: Option.none() }),
	sets: [],
	live: [],
	visible: true,
	runPage: runPageInit,
	papercutsPage: page,
	heatmapPage: heatmapPageInit,
});

test("the page lists the reports, links each time to its run at that moment and opens a form to decide one", () => {
	Scene.scene(
		{ update: appUpdate, view: appView },
		Scene.given(shell(loaded([papercut("a", null), papercut("b", "fixed")]))),
		Scene.tap(({ html }) => {
			expect(Scene.textContent(Option.getOrThrow(Scene.find(html, ".cutlist")))).toContain("summary b");
			expect(Scene.getAllByRole("link", { name: /\d/ })(html).map((link) => link.data?.attrs?.["href"] ?? link.data?.props?.["href"])).toContain("/?run=run-1&t=12");
		}),
		Scene.click(Scene.role("button", { name: "decide" })),
		Scene.type(Scene.placeholder("reason"), "not reproducible"),
		Scene.type(Scene.placeholder("evidence"), "ran it twice"),
		Scene.submit(Scene.role("form")),
		Scene.Command.resolve(SaveDecision, Message.SavedDecision({ report: "a" })),
		Scene.Command.resolve(LoadReports, Message.LoadedReports({ reports: [papercut("a", "waiting")] })),
		Scene.tap(({ html }) => expect(Scene.textContent(Option.getOrThrow(Scene.find(html, ".cutlist")))).toContain("waiting")),
	);
});
