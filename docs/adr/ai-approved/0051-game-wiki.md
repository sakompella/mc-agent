# 0051. A game wiki generated from game data, behind a switch

- Status: accepted
- Date: 2026-11-21
- Approved by: none yet (agent decision, recording Aditya's request of 2026-11-21); making it the default waits for Aditya

## Context

RuneBench gives each agent a `wiki/` folder of markdown generated from the game's data (items, NPCs, shops, skills, quests) and tells it to grep there. Our agent has only what it learns by playing and what it knows from training. ADR-0042 says the harness exposes capabilities and gives no advice and no curation, and ADR-0030 lets the agent do what a fair player could. Aditya, 2026-11-21: build a small wiki for the early to mid game, generated from data, `/work/wiki`.

## Decision

A reference of the game's rules and contents, by game id, generated from the vanilla game's data, and a run spec switch that puts it in the agent's workspace.

- **Content.** One page per item, block and mob of a hand-chosen list of about 190 ids (the early to mid game: wood, stone, iron and diamond tools and armor, crafting table, furnace, chest, food, the common blocks and ores, the hostile and food mobs; the list is `tools/src/wiki/scope.ts`), and six mechanics pages (tools and mining, ore generation, time and light, hunger and food, fuel and smelting, damage and armor), with a README (where each kind of page is) and a tag list. Item pages start with how to get the item (`craft`, `smelt`, `drops from` lines, recipes as grids with tags resolved to items or `any NAME`), then its stats and what it is used in; each page keeps one thing's facts under one heading, leads with its most needed fact and uses the same leading words throughout. Block pages give hardness, the tool tier and the seconds to break it with each tool, its drops and where ores generate. Mob pages give health, drops and the biomes it spawns in. Ids are bare, as the SDK names them.
- **Source.** The vanilla client jar's recipes, loot tables, tags, world generation and English names, the data generator's item report (stack sizes, durability, damage, armor, food, tool speeds) and the `minecraft-data` package's block hardness. What no data file holds (mob health and behaviour, fuel burn times, rules such as hunger) is written in the generator with a minecraft.wiki source line. `bun tools/src/game-files.ts` copies those files from the user's own installed client (`client/main`) into `run/game-files`, and `bun tools/src/wiki.ts` writes the pages from there to `~/lamo/wiki/1.21.11`; both are outside git, and no file of the game is committed. A run never fetches anything.
- **What it is not.** It gives no advice: no ranking of what to do, no route, no strategy, no mention of this world. It names no seed, coordinate or structure, and leaves chest loot out. Every fact in it is one a player can read on the game's public wiki (ADR-0030).
- **Switch.** `agent.wiki` in a run spec: `true` for `~/lamo/wiki/1.21.11`, or a wiki directory; off by default. The runtime copies the directory into the workspace as `/work/wiki`, puts one pointer sentence in `/work/docs/README.md`, before its first section, and in the system prompts of the main conversation and of task children (`WIKI_POINTER` in `sandbox/src/knowledge.ts`): `The wiki at /work/wiki has a page per game id. Look up an item to craft or smelt it, a block to mine it, a mob to fight or hunt it; /work/wiki/README.md has the layout.` It leads with `wiki`, says what it is and names the cases for reading it, and holds none of the wiki's own content (a fact in the style of ADR-0023; Aditya, 2026-11-21, after two live runs in which the agent saw the wiki and hardly used it), and records the sha256 of the copy in the manifest (`knowledge.wikiSha256`, present only with the wiki) and so in the trial description and the spec's conditions digest. Wiki runs compare only with wiki runs.
- **ADR-0042.** Its rule is about the harness's advice on how to play and about curating the agent's own notes and programs. The wiki is a reference of what the game's data says, as the SDK's README is of what the SDK does; picking which ids get a page is the one hand-made part, and it ranks nothing. It stays behind the switch until Aditya approves it as the default.

## Consequences

- A game update changes the wiki: regenerate it, and the hash tells the runs apart.
- The scope list is the one place to add a page.
- Copying the game files needs Java 21 once (the data generator's item report); the generator needs the `minecraft-data` package in `tools/`.
