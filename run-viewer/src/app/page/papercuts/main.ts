import { Effect, Option, Schema } from "effect";
import { AsyncData, Command, Update } from "foldkit";
import { defineMessageUnion } from "foldkit/message";
import { replaceUrl } from "foldkit/navigation";
import { modifyFields } from "foldkit/struct";
import { type Papercut, Papercuts, Verdict } from "../../../wire.ts";
import { papercutsRouter } from "../../route.ts";

// MODEL

export type Verdict = typeof Verdict.Type;

export const VERDICTS: ReadonlyArray<Verdict> = Verdict.literals;

/** The decisions the list can be cut to; the reports with no decision are `undecided`. */
export const Choice = Schema.Literals([...VERDICTS, "undecided"]);

export type Choice = typeof Choice.Type;

/** A decision being written on one report. A commit goes only with `fixed`. */
export const Draft = Schema.Struct({
	report: Schema.String,
	decision: Verdict,
	reason: Schema.String,
	evidence: Schema.String,
	commit: Schema.String,
	saving: Schema.Boolean,
	error: Schema.Option(Schema.String),
});

export type Draft = typeof Draft.Type;

export const Reports = AsyncData.Schema(Papercuts, Schema.String);

/** Every report of every run, newest first, the decision they are cut to (none: all of them), and at most one decision being written. */
export const Model = Schema.Struct({ reports: Reports.schema, choice: Schema.Option(Choice), draft: Schema.Option(Draft) });

export type Model = typeof Model.Type;

/** What the server's decision endpoint takes: `commit` is there exactly when the decision is `fixed`. */
export const DecisionBody = Schema.Struct({ report: Schema.String, decision: Verdict, reason: Schema.String, evidence: Schema.String, commit: Schema.optionalKey(Schema.String) });

export type DecisionBody = typeof DecisionBody.Type;

export const bodyOf = (draft: Draft): DecisionBody => {
	const { report, decision, reason, evidence } = draft;

	return decision === "fixed" ? { report, decision, reason, evidence, commit: draft.commit } : { report, decision, reason, evidence };
};

export const choiceOf = (decision: Option.Option<string>): Option.Option<Choice> => Option.flatMap(decision, Schema.decodeUnknownOption(Choice));

export const select = (reports: ReadonlyArray<Papercut>, choice: Option.Option<Choice>): ReadonlyArray<Papercut> =>
	Option.match(choice, { onNone: () => reports, onSome: (wanted) => reports.filter((item) => (item.decision?.decision ?? "undecided") === wanted) });

// MESSAGE

export const Message = defineMessageUnion({
	LoadedReports: { reports: Papercuts },
	FailedReports: { error: Schema.String },
	ChoseDecision: { choice: Schema.Option(Choice) },
	CompletedUrlChange: {},
	OpenedDraft: { report: Schema.String },
	ClosedDraft: {},
	ChoseVerdict: { decision: Verdict },
	TypedReason: { text: Schema.String },
	TypedEvidence: { text: Schema.String },
	TypedCommit: { text: Schema.String },
	SubmittedDraft: {},
	SavedDecision: { report: Schema.String },
	FailedDecision: { report: Schema.String, error: Schema.String },
});

export type Message = typeof Message.Type;

// COMMAND

class RequestFailed extends Schema.TaggedError<RequestFailed>()("RequestFailed", { reason: Schema.String }) {}

const exchange = (url: string, init: RequestInit = {}) =>
	Effect.tryPromise({
		try: async () => {
			const response = await fetch(url, init);

			return { ok: response.ok, text: await response.text() };
		},
		catch: (error) => new RequestFailed({ reason: String(error) }),
	});

export const LoadReports = Command.define("LoadReports", {
	messages: [Message.LoadedReports, Message.FailedReports],
	execute: exchange("/api/papercuts").pipe(
		Effect.flatMap(({ ok, text }) =>
			ok
				? Schema.decodeEffect(Schema.fromJsonString(Papercuts))(text).pipe(Effect.mapError((error) => new RequestFailed({ reason: String(error) })))
				: Effect.fail(new RequestFailed({ reason: text })),
		),
		Effect.map((reports) => Message.LoadedReports({ reports })),
		Effect.catch((error) => Effect.succeed(Message.FailedReports({ error: error.reason }))),
	),
});

/** Appends a decision to the log; the server checks it and answers a refusal in words. */
export const SaveDecision = Command.define("SaveDecision", {
	args: { body: DecisionBody },
	messages: [Message.SavedDecision, Message.FailedDecision],
	execute: ({ body }) =>
		exchange("/api/papercuts/decisions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).pipe(
			Effect.map(({ ok, text }) => (ok ? Message.SavedDecision({ report: body.report }) : Message.FailedDecision({ report: body.report, error: text }))),
			Effect.catch((error) => Effect.succeed(Message.FailedDecision({ report: body.report, error: error.reason }))),
		),
});

/** Puts the cut in the URL, which the app then reads back into the model. */
export const ShowChoice = Command.define("ShowChoice", {
	args: { url: Schema.String },
	messages: [Message.CompletedUrlChange],
	execute: ({ url }) => replaceUrl(url).pipe(Effect.as(Message.CompletedUrlChange())),
});

// UPDATE

type Return = Update.Return<Model, Message>;

/** Fetches the reports again; the ones on screen stay until the answer, and a request already in flight is not repeated. */
const reload = (model: Model): Return =>
	Option.match(AsyncData.revalidateOrLoad(model.reports), {
		onNone: () => ({ model }),
		onSome: (reports) => ({ model: modifyFields(model, { reports: () => reports }), commands: [LoadReports()] }),
	});

/** Arriving at the page, or at the same page with another cut. */
export const enter = (model: Model, wanted: Readonly<{ decision: Option.Option<string> }>): Return => reload(modifyFields(model, { choice: () => choiceOf(wanted.decision) }));

const drafted = (model: Model, change: (draft: Draft) => Draft): Return => ({ model: modifyFields(model, { draft: (draft) => Option.map(draft, change) }) });

/** A decision on its way to the log keeps its form: it cannot be closed or replaced until the viewer answers, so the answer always finds the form it was sent from. */
export const saving = (model: Model): boolean => Option.exists(model.draft, (draft) => draft.saving);

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		LoadedReports: ({ reports }) => ({ model: modifyFields(model, { reports: () => Reports.Success({ data: reports }) }) }),
		FailedReports: ({ error }) => ({ model: modifyFields(model, { reports: () => Reports.Failure({ error }) }) }),
		ChoseDecision: ({ choice }) => ({ model, commands: [ShowChoice({ url: papercutsRouter({ decision: choice }) })] }),
		CompletedUrlChange: () => ({ model }),
		OpenedDraft: ({ report }) =>
			saving(model)
				? { model }
				: { model: modifyFields(model, { draft: () => Option.some({ report, decision: "waiting", reason: "", evidence: "", commit: "", saving: false, error: Option.none() }) }) },
		ClosedDraft: () => (saving(model) ? { model } : { model: modifyFields(model, { draft: () => Option.none() }) }),

		ChoseVerdict: ({ decision }) => drafted(model, (draft) => ({ ...draft, decision })),
		TypedReason: ({ text }) => drafted(model, (draft) => ({ ...draft, reason: text })),
		TypedEvidence: ({ text }) => drafted(model, (draft) => ({ ...draft, evidence: text })),
		TypedCommit: ({ text }) => drafted(model, (draft) => ({ ...draft, commit: text })),
		SubmittedDraft: () =>
			Option.match(model.draft, {
				onNone: () => ({ model }),
				onSome: (draft) => ({ model: modifyFields(model, { draft: () => Option.some({ ...draft, saving: true, error: Option.none() }) }), commands: [SaveDecision({ body: bodyOf(draft) })] }),
			}),
		SavedDecision: ({ report }) => reload(modifyFields(model, { draft: (draft) => (Option.exists(draft, (open) => open.report === report) ? Option.none() : draft) })),
		FailedDecision: ({ report, error }) => drafted(model, (draft) => (draft.report === report ? { ...draft, saving: false, error: Option.some(error) } : draft)),
	});

export const init: Model = { reports: Reports.Idle(), choice: Option.none(), draft: Option.none() };
