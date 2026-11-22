import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GameData } from "./game-data.ts";
import { mechanicsPages } from "./mechanics.ts";
import { blockPage, itemPage, mobPage, pageContext } from "./pages.ts";
import { WIKI_SCOPE, type Scope } from "./scope.ts";

const tagLines = (data: GameData, usedTags: ReadonlySet<string>): string =>
	[
		"# Tags",
		"",
		"A `#name` in a recipe stands for any item in that tag. These are the tags the recipes on these pages use, with their members.",
		"",
		...[...usedTags].toSorted().map((tag) => `- #${tag}: ${data.tagMembers("item", tag).join(", ")}`),
		"",
	].join("\n");

const indexPage = (data: GameData, scope: Scope, mechanics: ReadonlyArray<string>): string =>
	[
		`# Minecraft Java ${data.version} wiki`,
		"",
		"A reference made from the game's own data files (recipes, loot tables, tags, world generation, item components), by game id, as the SDK names things (`oak_log`, with no namespace prefix). It says what exists and how the game works; nothing in it is about this world. Grep it: `grep -ril iron_ingot /work/wiki`.",
		"",
		"Pages by game id:",
		"",
		"- `items/ID.md`: how to get the item (crafting grids, furnace and other cooking, blocks and mobs that drop it), its stats (stack size, durability, damage, armor, food, fuel) and what it is used in",
		"- `blocks/ID.md`: hardness, the tool and tier needed, seconds to break with each tool, what it drops, and for ores where they generate",
		"- `mobs/ID.md`: health, behaviour, drops, and the biomes where it spawns",
		"- `mechanics/NAME.md`: rules the data files do not hold, each with its source",
		"- `tags.md`: the members of the item tags (`#planks` and so on) that recipes name",
		"",
		"Chest loot and structures are not here. Amounts are for the vanilla game on Normal difficulty. Pages are listed below.",
		"",
		"## Mechanics",
		"",
		...mechanics.map((path) => `- ${path}`),
		"",
		"## Items",
		"",
		scope.items.join(", "),
		"",
		"## Blocks",
		"",
		scope.blocks.join(", "),
		"",
		"## Mobs",
		"",
		scope.mobs.join(", "),
		"",
	].join("\n");

/** Every page of the wiki, by path below its directory. */
export const wikiPages = (data: GameData, scope: Scope = WIKI_SCOPE): Map<string, string> => {
	const context = pageContext(data, scope);
	const items = scope.items.map((id) => [`items/${id}.md`, itemPage(context, id)] as const);
	const blocks = scope.blocks.map((id) => [`blocks/${id}.md`, blockPage(context, id)] as const);
	const mobs = scope.mobs.map((id) => [`mobs/${id}.md`, mobPage(context, id)] as const);
	const mechanics = mechanicsPages(data, scope.items);

	return new Map([["README.md", indexPage(data, scope, [...mechanics.keys()])], ...items, ...blocks, ...mobs, ...mechanics, ["tags.md", tagLines(data, context.usedTags)]]);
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
