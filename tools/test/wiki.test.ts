import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { loadGameData } from "../src/wiki/game-data.ts";
import { wikiPages, writeWiki } from "../src/wiki/generate.ts";
import type { Scope } from "../src/wiki/scope.ts";
import { directorySource, jarSource } from "../src/wiki/source.ts";
import { zipOf } from "../src/testing/zip-fixture.ts";

const SAMPLE = resolve(import.meta.dir, "wiki-sample");

const SCOPE: Scope = { items: ["iron_pickaxe", "iron_ingot", "oak_planks", "cooked_beef", "stick", "torch"], blocks: ["iron_ore", "stone", "oak_leaves"], mobs: ["cow", "zombie"] };

const sampleData = () => loadGameData(directorySource(SAMPLE), join(SAMPLE, "reports"), join(SAMPLE, "block-data"));

const filesBelow = (directory: string): string[] => readdirSync(directory, { recursive: true, withFileTypes: true }).flatMap((entry) => (entry.isFile() ? [join(entry.parentPath, entry.name)] : []));

const pages = wikiPages(sampleData(), SCOPE);

const page = (path: string): string => {
	const text = pages.get(path);

	if (text === undefined) throw new Error(`no page ${path}`);

	return text;
};

test("the sample makes one page per id of the scope, the six mechanics pages, the index and the tags", () => {
	expect([...pages.keys()].toSorted()).toEqual(
		[
			"README.md",
			"tags.md",
			...SCOPE.items.map((id) => `items/${id}.md`),
			...SCOPE.blocks.map((id) => `blocks/${id}.md`),
			...SCOPE.mobs.map((id) => `mobs/${id}.md`),
			...["tools-and-mining", "ore-generation", "time-and-light", "hunger-and-food", "fuel-and-smelting", "damage-and-armor"].map((name) => `mechanics/${name}.md`),
		].toSorted(),
	);
});

test("ids are bare: no page says minecraft: before an id", () => {
	for (const [path, text] of pages) expect({ path, found: /minecraft:/.test(text) }).toEqual({ path, found: false });
});

test("a shaped recipe shows its grid, and a tag in it is listed with its members in tags.md", () => {
	expect(page("items/iron_pickaxe.md")).toContain(
		"    #iron_tool_materials  #iron_tool_materials  #iron_tool_materials\n    .                     stick                 .\n    .                     stick                 .",
	);
	expect(page("tags.md")).toContain("- #iron_tool_materials: iron_ingot");
});

test("an item page gives every way to get it and what it is used in", () => {
	const ingot = page("items/iron_ingot.md");

	expect(ingot).toContain("furnace (smelting), 10 s per item: iron_ore, raw_iron");
	expect(ingot).toContain("blast_furnace (blasting), 5 s per item: iron_ore, raw_iron");
	expect(ingot).toContain("makes 9 iron_ingot: iron_block");
	expect(ingot).toContain("- iron_pickaxe (crafting)");
});

test("an item page gives its stats: durability, damage, food, fuel", () => {
	expect(page("items/iron_pickaxe.md")).toContain("durability: 250 uses");
	expect(page("items/cooked_beef.md")).toContain("restores 8 hunger points");
	expect(page("items/stick.md")).toContain("fuel: burns 5 s, smelts 0.5 items");
	expect(page("items/oak_planks.md")).toContain("fuel: burns 15 s");
});

test("a block page says the tool tier, the seconds to break with each tool and the drops by tool", () => {
	const ore = page("blocks/iron_ore.md");

	expect(ore).toContain("a pickaxe of tier stone or better");
	expect(ore).toContain("bare hand 15 s (no drop)");
	expect(ore).toContain("stone_pickaxe 1.15 s");
	expect(ore).toContain("iron_ore 1, with Silk Touch");
	expect(ore).toContain("raw_iron 1, without Silk Touch (more with Fortune)");
	expect(page("blocks/oak_leaves.md")).toContain("oak_sapling 1, 5% chance, higher with Fortune");
});

test("an ore's page and the ore generation page take heights from the world generation data", () => {
	expect(page("blocks/iron_ore.md")).toContain("ore_iron_upper: veins of up to 9 blocks, 90 per chunk, y 80 to 319");
	expect(page("mechanics/ore-generation.md")).toContain("| ore_iron_upper | iron_ore, deepslate_iron_ore | 9 | 90 per chunk | 80 to 319 | middle 232 | plains |");
});

test("a mob page says its drops and where it spawns", () => {
	const cow = page("mobs/cow.md");

	expect(cow).toContain("passive; health 10 (5 hearts)");
	expect(cow).toContain("leather 0-2 (more with Looting)");
	expect(cow).toContain("creature, in groups of 4: Overworld plains");
	expect(page("mobs/zombie.md")).toContain("monster, in groups of 4: Overworld desert, plains");
});

test("the wiki is the same on every run, and writeWiki writes each page to its path", () => {
	expect([...wikiPages(sampleData(), SCOPE)]).toEqual([...pages]);

	const directory = mkdtempSync(join(tmpdir(), "wiki-"));
	const count = writeWiki(sampleData(), directory, SCOPE);
	const written = filesBelow(directory).map((path) => relative(directory, path));

	expect(count).toBe(pages.size);
	expect(written.toSorted()).toEqual([...pages.keys()].toSorted());
	expect(readFileSync(join(directory, "items", "stick.md"), "utf8")).toBe(page("items/stick.md"));
});

test("a jar source reads the inner jar of the server bundle as a directory source reads the same files", () => {
	const files = filesBelow(join(SAMPLE, "data"))
		.concat(filesBelow(join(SAMPLE, "assets")))
		.concat(join(SAMPLE, "version.json"))
		.map((path) => [relative(SAMPLE, path), readFileSync(path)] as const);

	const directory = mkdtempSync(join(tmpdir(), "wiki-jar-"));
	const bundle = zipOf([["META-INF/versions/1.21.11/server-1.21.11.jar", zipOf(files)]]);

	writeFileSync(join(directory, "bundle.jar"), bundle);

	const fromJar = loadGameData(jarSource(join(directory, "bundle.jar")), join(SAMPLE, "reports"), join(SAMPLE, "block-data"));

	expect([...wikiPages(fromJar, SCOPE)]).toEqual([...pages]);
});
