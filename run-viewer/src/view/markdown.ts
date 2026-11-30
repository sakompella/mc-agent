import { Data } from "effect";
import type { Html, HtmlBuilder } from "foldkit/html";

/** The Markdown the model writes in its thoughts, replies and summaries, as a tree. Raw HTML is plain text; a link is kept only if it is http or https. */
type InlineCases = {
	readonly Text: { readonly text: string };
	readonly Code: { readonly text: string };
	readonly Strong: { readonly children: ReadonlyArray<Inline> };
	readonly Em: { readonly children: ReadonlyArray<Inline> };
	readonly Link: { readonly href: string; readonly children: ReadonlyArray<Inline> };
};

export type Inline = Data.TaggedEnum<InlineCases>;

export const Inline = Data.taggedEnum<Inline>();

type BlockCases = {
	readonly Paragraph: { readonly children: ReadonlyArray<Inline> };
	readonly Heading: { readonly children: ReadonlyArray<Inline> };
	readonly CodeBlock: { readonly text: string };
	readonly List: { readonly ordered: boolean; readonly items: ReadonlyArray<ReadonlyArray<Inline>> };
};

export type Block = Data.TaggedEnum<BlockCases>;

export const Block = Data.taggedEnum<Block>();

const text = (value: string): Inline => Inline.Text({ text: value });

const LINK = /^\[([^\]]+)\]\((\S+?)\)/;

const SAFE_HREF = /^https?:\/\//;

const SPECIALS = /[`*[]/;

/** What one marker at the start of the text reads as, and how many characters it takes. */
interface Read {
	readonly parts: ReadonlyArray<Inline>;
	readonly length: number;
}

/** The code span, strong or emphasis `marker` opens at the start of `rest`, if it closes. */
const delimited = (rest: string, marker: string | undefined): Read | undefined => {
	const close = marker === "`" || marker === "**" || marker === "*" ? rest.indexOf(marker, marker.length) : -1;

	if (marker === "`" && close > 1) return { parts: [Inline.Code({ text: rest.slice(1, close) })], length: close + 1 };

	if (marker === "**" && close > 2) return { parts: [Inline.Strong({ children: parseInline(rest.slice(2, close)) })], length: close + 2 };

	if (marker === "*" && close > 1 && !/\s/.test(rest[1] ?? " ") && rest[close + 1] !== "*") return { parts: [Inline.Em({ children: parseInline(rest.slice(1, close)) })], length: close + 1 };

	return undefined;
};

/** The link at the start of `rest`: a link for an http(s) target, else its label and the target as text. */
const linked = (rest: string, marker: string | undefined): Read | undefined => {
	if (marker !== "[" || !LINK.test(rest)) return undefined;
	const [whole = "", label = "", href = ""] = LINK.exec(rest) ?? [];
	const children = parseInline(label);

	return { parts: SAFE_HREF.test(href) ? [Inline.Link({ href, children })] : [...children, text(` (${href})`)], length: whole.length };
};

/** The text at the start of `rest`, which starts with one of `SPECIALS`; a marker that opens nothing is plain text. */
const special = (rest: string): Read => {
	const marker = rest.startsWith("**") ? "**" : rest[0];

	return delimited(rest, marker) ?? linked(rest, marker) ?? { parts: [text(marker === "**" ? "**" : (marker ?? ""))], length: marker === "**" ? 2 : 1 };
};

export const parseInline = (source: string): ReadonlyArray<Inline> => {
	const out: Array<Inline> = [];
	let rest = source;

	while (rest !== "") {
		const at = rest.search(SPECIALS);

		if (at === -1) {
			out.push(text(rest));
			break;
		}

		if (at > 0) out.push(text(rest.slice(0, at)));
		const read = special(rest.slice(at));
		out.push(...read.parts);
		rest = rest.slice(at + read.length);
	}

	return out;
};

const ITEM = /^\s*([-*+]|\d+\.)\s+(.*)$/;

const HEADING = /^#{1,6}\s+(.*)$/;

const FENCE = /^\s*```/;

export const parseMarkdown = (source: string): ReadonlyArray<Block> => {
	const blocks: Array<Block> = [];
	const lines = source.split("\n");
	let paragraph: Array<string> = [];
	let code: Array<string> | undefined;

	const flush = (): void => {
		if (paragraph.length > 0) blocks.push(Block.Paragraph({ children: parseInline(paragraph.join("\n")) }));
		paragraph = [];
	};

	for (const line of lines) {
		const item = ITEM.exec(line);
		const last = blocks.at(-1);

		if (code !== undefined) {
			if (FENCE.test(line)) {
				blocks.push(Block.CodeBlock({ text: code.join("\n") }));
				code = undefined;
			} else code.push(line);
		} else if (FENCE.test(line)) {
			flush();
			code = [];
		} else if (line.trim() === "") flush();
		else if (HEADING.test(line)) {
			flush();
			blocks.push(Block.Heading({ children: parseInline(HEADING.exec(line)?.[1] ?? "") }));
		} else if (item !== null) {
			flush();
			const ordered = /\d/.test(item[1] ?? "");
			const children = parseInline(item[2] ?? "");

			if (last !== undefined && Block.$is("List")(last) && last.ordered === ordered) blocks[blocks.length - 1] = Block.List({ ordered, items: [...last.items, children] });
			else blocks.push(Block.List({ ordered, items: [children] }));
		} else paragraph.push(line);
	}

	if (code !== undefined) blocks.push(Block.CodeBlock({ text: code.join("\n") }));
	flush();

	return blocks;
};

const inlinesView = <Message>(h: HtmlBuilder<Message>, inlines: ReadonlyArray<Inline>): ReadonlyArray<Html | string> => inlines.map((inline) => inlineView(h, inline));

const inlineView = <Message>(h: HtmlBuilder<Message>, inline: Inline): Html | string =>
	Inline.$match(inline, {
		Text: ({ text: plain }) => plain,
		Code: ({ text: code }) => h.code([], [code]),
		Strong: ({ children }) => h.strong([], inlinesView(h, children)),
		Em: ({ children }) => h.em([], inlinesView(h, children)),
		Link: ({ href, children }) => h.a([h.Href(href)], inlinesView(h, children)),
	});

const blockView = <Message>(h: HtmlBuilder<Message>, block: Block): Html =>
	Block.$match(block, {
		Paragraph: ({ children }) => h.p([], inlinesView(h, children)),
		Heading: ({ children }) => h.p([], [h.strong([], inlinesView(h, children))]),
		CodeBlock: ({ text: code }) => h.pre([], [h.code([], [code])]),
		List: ({ ordered, items }) =>
			(ordered ? h.ol : h.ul)(
				[],
				items.map((item) => h.li([], inlinesView(h, item))),
			),
	});

/** Markdown as view nodes. The text goes in as text nodes, never as HTML. */
export const markdownView = <Message>(h: HtmlBuilder<Message>, source: string): ReadonlyArray<Html> => parseMarkdown(source).map((block) => blockView(h, block));
