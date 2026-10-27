import { Option } from "effect";
import { AsyncData } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { defineView } from "foldkit/submodel";
import { papercutView } from "../../../view/papercut.ts";
import type { Papercut } from "../../../wire.ts";
import { runRouter } from "../../route.ts";
import { type Choice, type Draft, Message, type Model, saving, select, VERDICTS } from "./main.ts";

type H = HtmlBuilder<Message>;

/** What the app shell puts on the page: its links and set toggles in the header, and the live client screens. */
export interface ViewInputs {
	readonly nav: () => Html;
	readonly lives: () => Html;
}

const CHOICES: ReadonlyArray<Choice> = ["undecided", ...VERDICTS];

const timeLink = (h: H, item: Papercut): Html =>
	h.a([h.Class("tm"), h.Href(runRouter({ run: Option.some(item.run), t: Option.some(item.offsetS) })), h.Title("Open the run at this moment")], [new Date(item.at).toLocaleString()]);

const field = (h: H, name: string, placeholder: string, value: string, toMessage: (text: string) => Message): Html =>
	h.input([h.Name(name), h.Placeholder(placeholder), h.Value(value), h.Required(true), h.OnInput(toMessage)]);

const formView = (h: H, draft: Draft): Html =>
	h.form(
		[h.Class("decide"), h.OnSubmit(Message.SubmittedDraft())],
		[
			h.select(
				[h.Name("decision"), h.AriaLabel("decision"), h.OnChange((value) => Message.ChoseVerdict({ decision: VERDICTS.find((verdict) => verdict === value) ?? draft.decision }))],
				VERDICTS.map((verdict) => h.keyed("option")(verdict, [h.Value(verdict), h.Selected(verdict === draft.decision)], [verdict])),
			),
			...(draft.decision === "fixed" ? [field(h, "commit", "commit", draft.commit, (text) => Message.TypedCommit({ text }))] : []),
			field(h, "reason", "reason", draft.reason, (text) => Message.TypedReason({ text })),
			field(h, "evidence", "evidence", draft.evidence, (text) => Message.TypedEvidence({ text })),
			h.button([h.Type("submit"), h.Disabled(draft.saving)], [draft.saving ? "saving" : "save"]),
			h.button([h.Type("button"), h.Disabled(draft.saving), h.OnClick(Message.ClosedDraft())], ["cancel"]),
			...Option.toArray(Option.map(draft.error, (error) => h.span([h.Class("error")], [error]))),
		],
	);

const decideView = (h: H, model: Model, item: Papercut): ReadonlyArray<Html> =>
	Option.match(
		Option.filter(model.draft, (draft) => draft.report === item.id),
		{
			onNone: () => [h.button([h.Class("decidebtn"), h.Disabled(saving(model)), h.OnClick(Message.OpenedDraft({ report: item.id }))], ["decide"])],
			onSome: (draft) => [formView(h, draft)],
		},
	);

const choiceSelect = (h: H, model: Model): Html =>
	h.label(
		[],
		[
			"decision ",
			h.select(
				[h.AriaLabel("decision"), h.OnChange((value) => Message.ChoseDecision({ choice: Option.liftPredicate(value, (text): text is Choice => CHOICES.some((one) => one === text)) }))],
				[
					h.keyed("option")("all", [h.Value("all"), h.Selected(Option.isNone(model.choice))], ["all"]),
					...CHOICES.map((choice) => h.keyed("option")(choice, [h.Value(choice), h.Selected(Option.contains(model.choice, choice))], [choice])),
				],
			),
		],
	);

/** The papercuts page: every report of every run, newest first, cut to one decision when the URL says so, each with a form to decide it. */
export const view = defineView<Model, Message, ViewInputs>((model, inputs, h) => {
	const reports = AsyncData.getOrElse(model.reports, () => []);
	const shown = select(reports, model.choice);

	return h.div(
		[h.Class("page list cuts")],
		[
			h.header(
				[h.Class("top")],
				[
					h.a([h.Class("button"), h.Href(runRouter({ run: Option.none(), t: Option.none() }))], ["Runs"]),
					h.span([h.Class("who")], [h.span([h.Class("t")], ["Papercuts"])]),
					choiceSelect(h, model),
					h.span([h.Class("count")], [`${shown.length} of ${reports.length}`]),
					inputs.nav(),
				],
			),
			inputs.lives(),
			h.main(
				[h.Class("cutlist papercuts")],
				AsyncData.matchDataSplitEmpty(model.reports, {
					onIdle: () => [h.p([h.Class("none")], ["Loading the papercuts."])],
					onLoading: () => [h.p([h.Class("none")], ["Loading the papercuts."])],
					onFailure: (error) => [h.p([h.Class("err")], [`The papercuts did not load: ${error}`])],
					onData: () => (shown.length === 0 ? [h.p([h.Class("none")], ["No papercuts here."])] : shown.map((item) => papercutView(h, item, timeLink(h, item), decideView(h, model, item)))),
				}),
			),
		],
	);
});
