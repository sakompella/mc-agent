import { Option, Predicate } from "effect";
import { createKeyedLazy, type Html, type HtmlBuilder } from "foldkit/html";
import { codeHTML } from "../../../view/code-display.ts";
import { jsonHTML, outputHTML } from "../../../view/json-view.ts";
import { markdownView } from "../../../view/markdown.ts";
import { memo } from "../../../view/memo.ts";
import { type CallStep, type MomentOf, type Program, pathOf, type Step, stepKey, steps } from "../../../view/steps.ts";
import type { Run } from "../../../wire.ts";
import { Message } from "./main.ts";
import { KeepInView } from "./mount.ts";

type H = HtmlBuilder<Message>;

export const clockText = (ms: number): string => {
	const seconds = Math.max(0, Math.floor(ms / 1000));

	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

export const firstLine = (text: string): string => text.split("\n").find((line) => line.trim() !== "") ?? "";

const took = (at: number, end: number | null): string => (end !== null && end - at >= 100 ? `${((end - at) / 1000).toFixed(1)} s` : "");

interface Status {
	readonly text: string;
	readonly tone: "ok" | "bad" | "run";
}

/** How a command or program ended; one with no end is running while the run is and was interrupted once it stopped. */
const ended = (run: Run, status: string | null): Status =>
	status === null
		? run.status === "running"
			? { text: "running", tone: "run" }
			: { text: "interrupted", tone: "bad" }
		: { text: status, tone: status === "exit 0" || status === "ended" ? "ok" : "bad" };

const statusView = (h: H, status: Status): Html => h.span([h.Class(`status ${status.tone}`)], [status.text]);

export const frameUrl = (run: Run, image: string): string => `/api/runs/${encodeURIComponent(run.id)}/frames/${image}`;

const label = (h: H, text: string): Html => h.span([h.Class("lbl")], [text]);

const code = (h: H, text: string, previous: string | null = null): Html => h.div([h.Class("code"), h.InnerHTML(codeHTML(text, previous))]);

const output = (h: H, text: string): Html => h.div([h.Class("out"), h.InnerHTML(outputHTML(text))]);

const json = (h: H, value: MomentOf<"tool">["args"]): Html => h.div([h.InnerHTML(jsonHTML(value))]);

/** A time that moves the playhead there. Inside a step's fold line it does not unfold the step. */
export const timeView = (h: H, run: Run, at: number, text = clockText(at - run.startedAt)): Html =>
	h.span([h.Class("tm"), h.OnClick(Message.ClickedTime({ at }), { defaultAction: "Prevent", propagation: "Stop" })], [text]);

export const lookChip = (h: H, look: MomentOf<"look">): Html =>
	h.span(
		[h.Class("chip look"), h.Title(look.via), h.OnClick(Message.ClickedLook({ at: look.at, image: look.image }), { defaultAction: "Prevent", propagation: "Stop" })],
		[`look · ${look.label || look.via}`],
	);

const commandView = (h: H, run: Run, command: MomentOf<"bash">): ReadonlyArray<Html> => {
	const log = command.output ?? command.tail;

	return [label(h, "ENDED"), statusView(h, ended(run, command.status)), ...(log ? [label(h, command.output === null ? "OUTPUT (TAIL)" : "OUTPUT"), output(h, log)] : [])];
};

/** A program's source, or a note when the command that ran it already shows it, as a heredoc does. */
const programView = (h: H, run: Run, { execution, previous }: Program, command = ""): Html => {
	const missing =
		execution.end !== null
			? "(the source was not recorded)"
			: run.status === "running"
				? "(the source is recorded when the program ends)"
				: "(the run stopped before the program ended, so its source was not recorded)";

	const source = execution.source;

	const shown =
		source === null
			? h.p([h.Class("none")], [missing])
			: source.trim() !== "" && command.includes(source.trim())
				? h.p([h.Class("none")], ["The source is in the command above."])
				: code(h, source, previous);

	return h.details(
		[h.Class("program")],
		[h.summary([], [`program ${execution.program ?? execution.execution} · `, statusView(h, ended(run, execution.end === null ? null : "ended")), ` ${took(execution.at, execution.end)}`]), shown],
	);
};

/** What a step's row shows besides itself: whether it is after the playhead or the step the playhead is at, what is unfolded and the summary lines by call. */
interface StepState {
	readonly future: boolean;
	readonly now: boolean;
	readonly open: ReadonlySet<string>;
	readonly gists: ReadonlyMap<string, string>;
}

const head = (h: H, run: Run, at: Option.Option<number>, name: string, line: string, extra: ReadonlyArray<Html>): Html =>
	h.div([h.Class("head")], [...Option.toArray(Option.map(at, (time) => timeView(h, run, time))), h.span([h.Class("name")], [name]), h.span([h.Class("line")], [line]), ...extra]);

const rowClass = (base: string, state: StepState): string => [base, state.future ? "future" : "", state.now ? "now" : ""].filter((name) => name !== "").join(" ");

const marker = (h: H, state: StepState): ReadonlyArray<Html> => (state.now ? [h.i([h.Class("marker"), h.OnMount(KeepInView())])] : []);

/** A row that folds: its line, and its body only while it is unfolded. */
const folded = (h: H, key: string, attributes: ReadonlyArray<ReturnType<H["Class"]>>, summary: ReadonlyArray<Html>, body: () => ReadonlyArray<Html>, state: StepState): Html => {
	const open = state.open.has(key);

	return h.keyed("details")(
		key,
		[...attributes, h.Open(open), h.OnToggle((isOpen) => Message.ToggledStep({ key, open: isOpen }))],
		[h.summary([], summary), ...(open ? [h.div([h.Class("body expanded")], body())] : [])],
	);
};

const callView = (h: H, run: Run, step: CallStep, top: boolean, state: StepState): Html => {
	const { tool } = step;
	const key = stepKey(step);
	const at = top ? Option.some(step.at) : Option.none();
	const name = tool.index === undefined ? tool.name : `[${tool.index}] ${tool.name}`;
	const rowAttributes = top ? [h.Class(rowClass("step call", state))] : [h.Class("step call")];
	const inner = { ...state, future: false, now: false };

	if (step.nested.length > 0) {
		return h.keyed("div")(key, rowAttributes, [
			...marker(h, state),
			head(h, run, at, name, `${step.nested.length} calls`, tool.ok ? [] : [statusView(h, { text: "failed", tone: "bad" })]),
			h.div(
				[h.Class("nested")],
				step.nested.map((nested) => callView(h, run, nested, false, inner)),
			),
		]);
	}

	const path = pathOf(tool);
	const line = path !== "" ? path : step.code === null ? JSON.stringify(tool.args) : firstLine(step.code);
	const lines = step.code?.split("\n").length ?? 0;
	const status: Option.Option<Status> = step.command !== null ? Option.some(ended(run, step.command.status)) : tool.ok ? Option.none() : Option.some({ text: "failed", tone: "bad" });

	const extra = [
		...(lines > 1 ? [h.span([h.Class("more")], [path !== "" ? `${lines} lines` : `+${lines - 1} lines`])] : []),
		...Option.toArray(Option.map(status, (shown) => statusView(h, shown))),
		h.span([h.Class("took")], [took(step.command?.at ?? tool.at, step.command === null ? tool.end : step.command.end)]),
	];

	const gist = Option.fromUndefinedOr(state.gists.get(tool.id));

	const summary = [
		...marker(h, state),
		head(h, run, at, name, line, extra),
		...(step.looks.length > 0
			? [
					h.div(
						[h.Class("chips")],
						step.looks.map((look) => lookChip(h, look)),
					),
				]
			: []),
		...Option.toArray(Option.map(gist, (text) => h.div([h.Class("gist")], [text]))),
	];

	const seen = tool.name === "read" ? step.looks : [];

	const body = (): ReadonlyArray<Html> =>
		seen.length > 0
			? seen.map((look) => h.img([h.Class("seen"), h.Src(frameUrl(run, look.image)), h.Alt(`what the agent saw: ${look.label || look.via}`)]))
			: [
					step.code === null ? json(h, tool.args) : code(h, step.code, step.previous),
					...(step.programs.length > 0 ? [label(h, "PROGRAMS"), ...step.programs.map((program) => programView(h, run, program, step.code ?? ""))] : []),
					...(step.command !== null ? commandView(h, run, step.command) : tool.result !== "" ? [label(h, "RESULT"), output(h, tool.result)] : []),
				];

	return folded(h, key, rowAttributes, summary, body, state);
};

/** The prompt a model call from code sent: the request's `prompt` when it is JSON with one, else the request as it is. */
const promptOf = (request: string | null): string => {
	try {
		const parsed: unknown = JSON.parse(request ?? "null");

		return Predicate.isObject(parsed) && "prompt" in parsed && Predicate.isString(parsed.prompt) ? parsed.prompt : (request ?? "");
	} catch {
		return request ?? "";
	}
};

const foldedStep = (h: H, run: Run, step: Step, state: StepState, name: string, line: string, status: Option.Option<Status>, body: () => ReadonlyArray<Html>): Html =>
	folded(
		h,
		stepKey(step),
		[h.Class(rowClass("step call", state))],
		[...marker(h, state), head(h, run, Option.some(step.at), name, line, Option.toArray(Option.map(status, (shown) => statusView(h, shown))))],
		body,
		state,
	);

const row = (h: H, run: Run, step: Step, state: StepState, base: string, children: ReadonlyArray<Html>): Html =>
	h.keyed("div")(stepKey(step), [h.Class(rowClass(base, state))], [...marker(h, state), timeView(h, run, step.at), ...children]);

/** One row of the step list: a thought, an event, a tool call folded to one line with its summary under it, a look chip, or what code did on its own. */
const stepView = (h: H, run: Run, step: Step, state: StepState): Html => {
	switch (step.kind) {
		case "call":
			return callView(h, run, step, true, state);
		case "event":
			return row(h, run, step, state, "step event row", [h.span([h.Class("who")], ["event"]), h.span([h.Class("text")], [step.text])]);
		case "words":
			return row(h, run, step, state, "step thought row", [
				h.div(
					[h.Class("body")],
					[...(step.thinking ? [h.div([h.Class("th md")], markdownView(h, step.thinking))] : []), ...(step.text ? [h.div([h.Class("said md")], markdownView(h, step.text))] : [])],
				),
			]);
		case "look":
			return row(h, run, step, state, "step row", [lookChip(h, step)]);
		case "llm":
			return foldedStep(
				h,
				run,
				step,
				state,
				"model call",
				`${step.alias ?? step.name}: ${firstLine(promptOf(step.prompt))}`,
				step.status === "ok" ? Option.none() : Option.some({ text: step.status, tone: "bad" }),
				() => [label(h, "PROMPT"), h.pre([h.Class("plain")], [promptOf(step.prompt)]), label(h, "ANSWER"), output(h, step.answer ?? step.status)],
			);
		case "log":
			return foldedStep(h, run, step, state, "log", `${step.level} ${step.event}`, step.level === "error" ? Option.some({ text: "error", tone: "bad" }) : Option.none(), () => [json(h, step.fields)]);
		case "execution":
			return foldedStep(h, run, step, state, "program", step.program ?? step.execution, Option.none(), () => [programView(h, run, { execution: step, previous: null })]);
		case "bash":
			return foldedStep(h, run, step, state, "bash", firstLine(step.command), Option.some(ended(run, step.status)), () => [code(h, step.command), ...commandView(h, run, step)]);
	}
};

const stepLists = new WeakMap<Run, ReadonlyArray<Step>>();

const stepsOf = (run: Run): ReadonlyArray<Step> => memo(stepLists, run, steps);

const rows = createKeyedLazy();

const rowOf = (h: H, run: Run, step: Step, future: boolean, now: boolean, open: ReadonlySet<string>, gists: ReadonlyMap<string, string>): Html => stepView(h, run, step, { future, now, open, gists });

/** The step list up to and past the playhead: steps after it are dimmed, and the one it is at is marked and kept in view. A row is drawn again only when its run, its place against the playhead or what is unfolded changes. */
export const stepsView = (h: H, run: Run, reached: number, open: ReadonlySet<string>, gists: ReadonlyMap<string, string>): Html => {
	const list = stepsOf(run);
	const now = Option.fromUndefinedOr(list.findLast((step) => step.at <= reached)).pipe(Option.map(stepKey));

	return h.div(
		[h.Class("pane"), h.Id("steps")],
		list.length > 0
			? list.map((step) => {
					const key = stepKey(step);

					return rows(key, rowOf, [h, run, step, step.at > reached, Option.contains(now, key), open, gists]);
				})
			: [h.p([h.Class("none")], ["No steps yet."])],
	);
};
