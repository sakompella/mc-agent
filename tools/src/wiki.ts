import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_WIKI_DIRECTORY } from "../../sandbox/src/knowledge.ts";
import { loadGameData } from "./wiki/game-data.ts";
import { writeWiki } from "./wiki/generate.ts";
import { jarSource } from "./wiki/source.ts";

const DEFAULT_JAR = join(homedir(), "lamo", "server", "server", "cache", "mojang_1.21.11.jar");

const USAGE = `usage: bun tools/src/wiki.ts [--out DIR] [--jar FILE]

Writes the game wiki for the agent (docs/adr/ai-approved/0051-game-wiki.md) from the vanilla server's data.
  --out DIR     where the pages go, emptied first (default ${DEFAULT_WIKI_DIRECTORY}, where a run spec's agent.wiki: true reads it)
  --jar FILE    Mojang's server jar, the one the server's cache holds (default ${DEFAULT_JAR})
JAVA names the Java 21 binary that runs the jar's data generator for the item report (default java); its output is kept in ~/.cache/lamo-wiki-reports.`;

const { values } = parseArgs({ options: { out: { type: "string" }, jar: { type: "string" }, help: { type: "boolean" } } });

if (values.help === true) {
	console.log(USAGE);
	process.exit(0);
}

const jar = resolve(values.jar ?? DEFAULT_JAR);

const out = resolve(values.out ?? DEFAULT_WIKI_DIRECTORY);

const reportsOf = (): string => {
	const work = join(homedir(), ".cache", "lamo-wiki-reports", basename(jar));
	const reports = join(work, "out", "reports");

	if (existsSync(join(reports, "items.json"))) return reports;

	mkdirSync(work, { recursive: true });

	const result = Bun.spawnSync([process.env["JAVA"] ?? "java", "-Xmx1500M", "-DbundlerMainClass=net.minecraft.data.Main", "-jar", jar, "--reports", "--output", "out"], {
		cwd: work,
		stdout: "ignore",
		stderr: "inherit",
	});

	if (!result.success) throw new Error("the data generator failed; set JAVA to a Java 21 binary");

	return reports;
};

const blockDataDirectory = join(dirname(Bun.fileURLToPath(import.meta.resolve("minecraft-data/package.json"))), "minecraft-data", "data", "pc", "1.21.11");

const data = loadGameData(jarSource(jar), reportsOf(), blockDataDirectory);

console.log(`wrote ${writeWiki(data, out)} pages of the ${data.version} wiki to ${out}`);
