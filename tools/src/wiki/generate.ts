import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GameData } from "./game-data.ts";
import { mechanicsPages } from "./mechanics.ts";
import { blockPage, itemPage, mobPage, pageContext } from "./pages.ts";
import { WIKI_SCOPE, type Scope } from "./scope.ts";

/** `tags.md`: the items behind each `any NAME` of the recipes on the pages. */
const tagLines = (data: GameData, usedTags: ReadonlySet<string>): string => [...[...usedTags].toSorted().map((tag) => `any ${tag}: ${data.tagMembers("item", tag).join(", ")}`), ""].join("\n");

/** `README.md`: where each kind of page is. `ls items blocks mobs` lists the ids. */
const indexPage = (data: GameData, mechanics: ReadonlyArray<string>): string =>
	[
		`# Minecraft ${data.version} wiki`,
		"",
		"items/ID.md: how to get an item (craft, smelt, drops), its stats, what it goes into",
		"blocks/ID.md: what a block needs, how long it takes to mine, its drops, where ores generate",
		"mobs/ID.md: a mob's health, drops, spawns",
		`mechanics/NAME.md: ${mechanics.map((path) => path.replace(/^mechanics\//, "").replace(/\.md$/, "")).join(", ")}`,
		"tags.md: the items behind each `any NAME` in a recipe",
		"",
		"ID is a game id, such as `oak_log`.",
		"",
	].join("\n");

/** Every page of the wiki, by path below its directory. */
export const wikiPages = (data: GameData, scope: Scope = WIKI_SCOPE): Map<string, string> => {
	const context = pageContext(data, scope);
	const items = scope.items.map((id) => [`items/${id}.md`, itemPage(context, id)] as const);
	const blocks = scope.blocks.map((id) => [`blocks/${id}.md`, blockPage(context, id)] as const);
	const mobs = scope.mobs.map((id) => [`mobs/${id}.md`, mobPage(context, id)] as const);
	const mechanics = mechanicsPages(data, scope.items);

	return new Map([["README.md", indexPage(data, [...mechanics.keys()])], ...items, ...blocks, ...mobs, ...mechanics, ["tags.md", tagLines(data, context.usedTags)]]);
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
