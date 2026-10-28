import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Block, Inline, parseMarkdown } from "../../src/view/markdown.ts";

const text = (value: string): Inline => Inline.Text({ text: value });

const links = (inlines: ReadonlyArray<Inline>): ReadonlyArray<string> =>
	inlines.flatMap((inline) =>
		Inline.$match(inline, {
			Text: () => [],
			Code: () => [],
			Strong: ({ children }) => links(children),
			Em: ({ children }) => links(children),
			Link: ({ href, children }) => [href, ...links(children)],
		}),
	);

const linksIn = (blocks: ReadonlyArray<Block>): ReadonlyArray<string> =>
	blocks.flatMap((block) =>
		Block.$match(block, {
			Paragraph: ({ children }) => links(children),
			Heading: ({ children }) => links(children),
			CodeBlock: () => [],
			List: ({ items }) => items.flatMap(links),
		}),
	);

test("bold, inline code, a list and a code block become nodes, and a script tag stays text", () => {
	const blocks = parseMarkdown("I will **check** the `door`.\n\n- first\n- second\n\n1. one\n\n```\nlet x = <b>1</b>\n```\n\n<script>alert(1)</script>");

	expect(blocks).toEqual([
		Block.Paragraph({ children: [text("I will "), Inline.Strong({ children: [text("check")] }), text(" the "), Inline.Code({ text: "door" }), text(".")] }),
		Block.List({ ordered: false, items: [[text("first")], [text("second")]] }),
		Block.List({ ordered: true, items: [[text("one")]] }),
		Block.CodeBlock({ text: "let x = <b>1</b>" }),
		Block.Paragraph({ children: [text("<script>alert(1)</script>")] }),
	]);
});

test("whatever the text, a link is kept only if it is http or https", () => {
	hegel.test((tc) => {
		const label = tc.draw(gs.text({ maxSize: 8 }));
		const target = tc.draw(gs.oneOf(gs.just("javascript:alert(1)"), gs.just("data:text/html,x"), gs.just("https://example.com/a"), gs.text({ maxSize: 12 })));
		const noise = tc.draw(gs.text({ maxSize: 30 }));

		for (const href of linksIn(parseMarkdown(`${noise}\n[${label}](${target})\n${noise}`))) expect(href).toMatch(/^https?:\/\//);
	});
});

test("text with no Markdown in it comes out unchanged", () => {
	hegel.test((tc) => {
		const plain = tc.draw(gs.text({ maxSize: 60 }).filter((value) => !/[`*[#\-+\d\s]/.test(value)));

		expect(parseMarkdown(plain)).toEqual(plain === "" ? [] : [Block.Paragraph({ children: [text(plain)] })]);
	});
});
