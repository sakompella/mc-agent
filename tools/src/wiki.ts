import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_WIKI_DIRECTORY } from "../../sandbox/src/knowledge.ts";
import { GAME_FILES_DIRECTORY } from "./game-files.ts";
import { loadGameData } from "./wiki/game-data.ts";
import { writeWiki } from "./wiki/generate.ts";
import { directorySource } from "./wiki/source.ts";

const USAGE = `usage: bun tools/src/wiki.ts [--out DIR] [--game-files DIR]

Writes the game wiki for the agent (docs/adr/ai-approved/0051-game-wiki.md) from the game's data.
  --out DIR          where the pages go, emptied first (default ${DEFAULT_WIKI_DIRECTORY}, where a run spec's agent.wiki: true reads it)
  --game-files DIR   the game's files and the data generator's reports, as bun tools/src/game-files.ts writes them (default ${GAME_FILES_DIRECTORY})`;

const { values } = parseArgs({ options: { out: { type: "string" }, "game-files": { type: "string" }, help: { type: "boolean" } } });

if (values.help === true) {
	console.log(USAGE);
	process.exit(0);
}

const gameFiles = resolve(values["game-files"] ?? GAME_FILES_DIRECTORY);

if (!existsSync(join(gameFiles, "version.json"))) {
	console.error(`no game files in ${gameFiles}; run bun tools/src/game-files.ts first`);
	process.exit(1);
}

const out = resolve(values.out ?? DEFAULT_WIKI_DIRECTORY);

const blockDataDirectory = join(dirname(Bun.fileURLToPath(import.meta.resolve("minecraft-data/package.json"))), "minecraft-data", "data", "pc", "1.21.11");

const data = loadGameData(directorySource(gameFiles), join(gameFiles, "generated", "reports"), blockDataDirectory);

console.log(`wrote ${writeWiki(data, out)} pages of the ${data.version} wiki to ${out}`);
