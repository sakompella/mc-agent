import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GameData } from "./game-data.ts";
import { mechanicsPages } from "./mechanics.ts";
import { blockPage, itemPage, mobPage, pageContext } from "./pages.ts";
import { WIKI_SCOPE, type Scope } from "./scope.ts";

/** `tags.md`: the items behind each `any NAME` of the recipes on the pages. */
const tagLines = (data: GameData, usedTags: ReadonlySet<string>): string => [...[...usedTags].toSorted().map((tag) => `any ${tag}: ${data.tagMembers("item", tag).join(", ")}`), ""].join("\n");

const sectionLines = (page: string, heading: string): string[] => (page.split(`## ${heading}\n\n`)[1] ?? "").split("\n\n")[0]?.split("\n") ?? [];

const LEAD_VERB = /^(craft|smelt|blast|smoke|cook|cut|smith|drops|found)\b/;

/** The ways to get an item, in the page's words: `craft, smelt, drops`. */
const itemEntry = (page: string): string => [...new Set(sectionLines(page, "How to get it").flatMap((line) => LEAD_VERB.exec(line)?.[1] ?? []))].join(", ");

/** What a block needs, from its page's `needs:` line. */
const blockEntry = (page: string): string =>
	sectionLines(page, "Mine")
		.find((line) => line.startsWith("needs: "))
		?.slice("needs: ".length) ?? "";

/** A mob's first line: its temperament and health. */
const mobEntry = (page: string): string => sectionLines(page, "Fight")[0] ?? "";

const entryLines = (directory: string, pages: ReadonlyArray<readonly [string, string]>, entry: (page: string) => string): string[] => [
	`## ${directory}/`,
	"",
	...pages.map(([path, page]) => `${path.slice(directory.length + 1, -".md".length)}: ${entry(page)}`),
	"",
];

/** `README.md`: where each kind of page is, then one line per id of items, blocks and mobs. */
const indexPage = (
	data: GameData,
	mechanics: ReadonlyArray<string>,
	pages: { items: ReadonlyArray<readonly [string, string]>; blocks: ReadonlyArray<readonly [string, string]>; mobs: ReadonlyArray<readonly [string, string]> },
): string =>
	[
		`# Minecraft ${data.version} wiki`,
		"",
		"items/ID.md: how to get an item (craft, smelt, drops), its stats, what it goes into",
		"blocks/ID.md: what a block needs, how long it takes to mine, its drops, where ores generate",
		"mobs/ID.md: a mob's health, drops, spawns",
		`mechanics/NAME.md: ${mechanics.map((path) => path.replace(/^mechanics\//, "").replace(/\.md$/, "")).join(", ")}`,
		"tags.md: the items behind each `any NAME` in a recipe",
		"",
		...entryLines("items", pages.items, itemEntry),
		...entryLines("blocks", pages.blocks, blockEntry),
		...entryLines("mobs", pages.mobs, mobEntry),
	].join("\n");

/** Every page of the wiki, by path below its directory. */
export const wikiPages = (data: GameData, scope: Scope = WIKI_SCOPE): Map<string, string> => {
	const context = pageContext(data, scope);
	const items = scope.items.map((id) => [`items/${id}.md`, itemPage(context, id)] as const);
	const blocks = scope.blocks.map((id) => [`blocks/${id}.md`, blockPage(context, id)] as const);
	const mobs = scope.mobs.map((id) => [`mobs/${id}.md`, mobPage(context, id)] as const);
	const mechanics = mechanicsPages(data, scope.items);

	return new Map([["README.md", indexPage(data, [...mechanics.keys()], { items, blocks, mobs })], ...items, ...blocks, ...mobs, ...mechanics, ["tags.md", tagLines(data, context.usedTags)]]);
};

/** Writes the pages below `directory`, which is emptied first. */
export const writeWiki = (data: GameData, directory: string, scope: Scope = WIKI_SCOPE): number => {
	const pages = wikiPages(data, scope);

	rmSync(directory, { recursive: true, force: true });

	for (const [path, text] of pages) {
		mkdirSync(dirname(join(directory, path)), { recursive: true });
		writeFileSync(join(directory, path), text);
	}

	return pages.size;
};
