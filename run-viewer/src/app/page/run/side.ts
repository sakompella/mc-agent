import { Match, Option } from "effect";
import { createLazy, type Html, type HtmlBuilder } from "foldkit/html";
import { markdownView } from "../../../view/markdown.ts";
import { memo } from "../../../view/memo.ts";
import { papercutView } from "../../../view/papercut.ts";
import { shownAt } from "../../../view/shown.ts";
import type { Papercut, Run, Summaries } from "../../../wire.ts";
import { FrameSource, Message, type Model, type Tab, type Watch } from "./main.ts";
import { KeepInView } from "./mount.ts";
import { clockText, frameUrl, stepsView, timeView } from "./steps.ts";

/** The run page's side: the tabs of steps, story, looks and papercuts. */

type H = HtmlBuilder<Message>;

const TABS: ReadonlyArray<Tab> = ["steps", "story", "looks", "papercuts"];

const TAB_NAMES: Readonly<Record<Tab, string>> = { steps: "Steps", story: "Story", looks: "Looks", papercuts: "Papercuts" };

/** The line that says the text is a model's summary, with the run's summary spend and what is still to come. */
export const summaryStatus = (summaries: Summaries): string => {
	const tokens = `${((summaries.spend.inputTokens + summaries.spend.outputTokens) / 1000).toFixed(1)}k of ${(summaries.capTokens / 1000).toFixed(0)}k tokens`;

	const state =
		summaries.state === "off"
			? "summaries off: no openai endpoint"
			: summaries.state === "capped"
				? `token cap reached, ${summaries.pending} not summarized`
				: summaries.pending > 0
					? `${summaries.pending} to come`
					: "";

	return [`summaries by ${summaries.model}, not the agent`, `${summaries.spend.calls} calls`, tokens, state, summaries.error === null ? "" : `last call failed: ${summaries.error}`]
		.filter((part) => part !== "")
		.join(" · ");
};

const stepList = createLazy();

const openSets = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();

const gistMaps = new WeakMap<Summaries, ReadonlyMap<string, string>>();

const NO_GISTS: ReadonlyMap<string, string> = new Map();

/** The unfolded steps and the summary lines by call, the same objects for as long as `open` and the summaries are, so the step rows can tell they did not change. */
const openSet = (open: ReadonlyArray<string>): ReadonlySet<string> => memo(openSets, open, (keys) => new Set(keys));

const gistsOf = (summaries: Summaries): ReadonlyMap<string, string> => memo(gistMaps, summaries, (shown) => new Map(shown.calls.map((line) => [line.call, line.text] as const)));

const stepListOf = (h: H, run: Run, reached: number, open: ReadonlyArray<string>, summaries: Option.Option<Summaries>): Html =>
	stepsView(h, run, reached, openSet(open), Option.match(summaries, { onNone: () => NO_GISTS, onSome: gistsOf }));

/** What the Story tab says above its paragraphs, or instead of them: summaries off, the cap reached, the last call failed, or how many windows are summarized while none is shown yet. */
export const storyNotice = (summaries: Summaries): Option.Option<string> => {
	if (summaries.state === "off") return Option.some("Summaries are off.");

	if (summaries.error !== null) return Option.some(`The last summary call failed: ${summaries.error}. ${summaries.pending} to come.`);

	if (summaries.state === "capped") return Option.some(`The token cap is reached: ${summaries.pending} not summarized.`);

	if (summaries.stories.length > 0) return Option.none();

	const { answered, total } = summaries.storyProgress;

	return Option.some(total > answered ? `Summarizing the story: ${answered} of ${total}.` : "No story yet: a paragraph comes at a natural break in the run, at most one a minute.");
};

const story = createLazy();

const storyOf = (h: H, run: Run, reached: number, summaries: Option.Option<Summaries>): Html =>
	h.div(
		[h.Class("pane story")],
		Option.match(summaries, {
			onNone: () => [h.p([h.Class("none")], ["Loading the summaries."])],
			onSome: (shown) => [
				...Option.toArray(Option.map(storyNotice(shown), (notice) => h.p([h.Class(shown.error === null ? "none" : "none err")], [notice]))),
				...shown.stories.map((paragraph) => {
					const inside = paragraph.start < reached && reached <= paragraph.end;
					const tone = paragraph.start >= reached ? "sum future" : inside ? "sum now" : "sum";

					return h.keyed("div")(
						`story:${paragraph.start}`,
						[h.Class(tone)],
						[
							...(inside ? [h.i([h.Class("marker"), h.OnMount(KeepInView())])] : []),
							timeView(h, run, paragraph.start, `${clockText(paragraph.start - run.startedAt)}–${clockText(paragraph.end - run.startedAt)}`),
							h.div([h.Class("text md")], markdownView(h, paragraph.text)),
						],
					);
				}),
			],
		}),
	);

const looksGrid = createLazy();

const looksOf = (h: H, run: Run, reached: number, picked: Option.Option<string>): Html => {
	const looks = run.moments.flatMap((moment) => (moment.kind === "look" ? [moment] : []));
	const shown = Option.fromNullOr(shownAt(run, ["look"], reached, Option.getOrNull(picked)));

	return h.div(
		[h.Class("pane looks")],
		looks.length === 0
			? [h.p([h.Class("none")], ["The agent never looked at the game in this run."])]
			: looks.map((look) =>
					h.keyed("figure")(
						`${look.at}:${look.image}:${look.label}`,
						[
							h.Class([look.at > reached ? "future" : "", Option.exists(shown, (on) => on.at === look.at && on.image === look.image) ? "on" : ""].join(" ").trim()),
							h.OnClick(Message.ClickedLook({ at: look.at, image: look.image })),
						],
						[h.img([h.Loading("lazy"), h.Alt(""), h.Src(frameUrl(run, look.image))]), h.figcaption([], [`${clockText(look.at - run.startedAt)} · ${look.label || look.via}`])],
					),
				),
	);
};

const papercutsOf = (h: H, run: Run, papercuts: ReadonlyArray<Papercut>): Html =>
	h.div(
		[h.Class("pane papercuts")],
		papercuts.length === 0
			? [h.p([h.Class("none")], ["No papercuts filed in this run."])]
			: papercuts.toReversed().map((item) => papercutView(h, item, timeView(h, run, run.startedAt + item.offsetS * 1000, clockText(item.offsetS * 1000)))),
	);

const tabLabel = (tab: Tab, watch: Watch): string => {
	const count = Match.value(tab).pipe(
		Match.when("looks", () => watch.run.moments.filter((moment) => moment.kind === "look").length),
		Match.when("papercuts", () => watch.papercuts.length),
		Match.orElse(() => 0),
	);

	return count > 0 ? `${TAB_NAMES[tab]} ${count}` : TAB_NAMES[tab];
};

export const sideView = (h: H, model: Model, watch: Watch, reached: number): Html => {
	const { run } = watch;
	const picked = FrameSource.match(watch.frame, { Agent: ({ picked: look }) => look, Client: () => Option.none<string>(), World: () => Option.none<string>() });

	const pane: Readonly<Record<Tab, () => Html>> = {
		steps: () => stepList(stepListOf, [h, run, reached, watch.open, watch.summaries]),
		story: () => story(storyOf, [h, run, reached, watch.summaries]),
		looks: () => looksGrid(looksOf, [h, run, reached, picked]),
		papercuts: () => papercutsOf(h, run, watch.papercuts),
	};

	const meta = model.tab === "steps" || model.tab === "story" ? Option.map(watch.summaries, summaryStatus) : Option.none();

	return h.section(
		[h.Class("side")],
		[
			h.div(
				[h.Class("sidehead")],
				[
					h.div(
						[h.Class("tabs"), h.Role("tablist")],
						TABS.map((tab) =>
							h.keyed("button")(tab, [h.Class(tab === model.tab ? "on" : ""), h.Role("tab"), h.AriaSelected(tab === model.tab), h.OnClick(Message.ChoseTab({ tab }))], [tabLabel(tab, watch)]),
						),
					),
					h.span([h.Class("summeta")], [Option.getOrElse(meta, () => "")]),
				],
			),
			pane[model.tab](),
		],
	);
};
