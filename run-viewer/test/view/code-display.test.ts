import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { codeHTML } from "../../src/view/code-display.ts";

const ENTITIES: ReadonlyMap<string, string> = new Map([
	["&amp;", "&"],
	["&lt;", "<"],
	["&gt;", ">"],
	["&quot;", '"'],
	["&#39;", "'"],
]);

/** Each line's source text and whether it is marked new, read back from the HTML the way a browser shows it. */
const shown = (html: string): { text: string; isNew: boolean }[] =>
	[...html.matchAll(/<div class="code-line( new)?"><span class="ln">\d+<\/span><span class="src">(.*?)<\/span><\/div>/gs)].map(([, mark, src]) => ({
		text: (src ?? "").replace(/<[^>]*>/g, "").replace(/&\w+;|&#39;/g, (entity) => ENTITIES.get(entity) ?? entity),
		isNew: mark !== undefined,
	}));

test("highlighting shows every line of the code as it is", () => {
	hegel.test((tc) => {
		const code = tc.draw(gs.text({ maxSize: 200 }));
		expect(shown(codeHTML(code)).map((line) => line.text)).toEqual(code.split("\n").map((line) => line || " "));
	});
});

test("a revision marks the lines the previous code did not have", () => {
	const lines = shown(codeHTML("const a = 1;\nconst b = 2;\n\nlog(b);", "const a = 1;\nlog(a);"));
	expect(lines.map((line) => line.isNew)).toEqual([false, true, false, true]);
});

test("a complete rewrite marks every nonblank line new, but an initial file has no revision marks", () => {
	expect(shown(codeHTML("x();\n\ny();", "z();")).map((line) => line.isNew)).toEqual([true, false, true]);
	expect(shown(codeHTML("x();\ny();")).map((line) => line.isNew)).toEqual([false, false]);
});
