import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Schema } from "effect";
import { VANILLA, VanillaManifest, VERSION } from "./make-launch-cmd.ts";
import { CHECKOUT } from "./tool.ts";
import { Zip } from "./zip.ts";

/** The untracked work directory that holds the game's files for the tools that read them, such as the wiki. */
export const GAME_FILES_DIRECTORY = join(CHECKOUT, "run", "game-files");

const MAIN = join(CHECKOUT, "client", "main");

const USAGE = `usage: bun tools/src/game-files.ts [--main DIR] [--jar FILE] [--out DIR]

Copies the game's data and assets from your own installed client into an untracked directory, and runs the game's data generator for its reports (generated/reports/).
  --main DIR    the launcher's game directory with versions/ and libraries/ (default ${MAIN}, which the client setup installs)
  --jar FILE    the vanilla client jar (default MAIN/versions/${VERSION}/${VERSION}.jar)
  --out DIR     where the files go, emptied first (default ${GAME_FILES_DIRECTORY})
JAVA names the Java 21 binary that runs the data generator (default java).`;

/** The jar's files that the tools read: `version.json`, the vanilla data pack and the resource pack; none whose name climbs out of its directory. */
export const isGameFile = (name: string): boolean => !name.split("/").includes("..") && (name === "version.json" || name.startsWith("data/minecraft/") || name.startsWith("assets/minecraft/"));

/** Writes the jar's game files below `out`, laid out as in the jar; returns how many. */
export const extractGameFiles = (jar: Zip, out: string): number => {
	const names = jar.names.filter(isGameFile);

	for (const name of names) {
		mkdirSync(dirname(join(out, name)), { recursive: true });
		writeFileSync(join(out, name), jar.file(name));
	}

	return names.length;
};

/**
 * The data generator's classpath: the client jar and the version's libraries that carry no OS rule.
 * The libraries with rules are the native ones (LWJGL, netty, jtracy), which the generator does not load.
 */
export const generatorClasspath = (main: string, manifest: VanillaManifest, jar: string): ReadonlyArray<string> => [
	...manifest.libraries.flatMap((library) => (library.rules === undefined && library.downloads?.artifact !== undefined ? [join(main, "libraries", library.downloads.artifact.path)] : [])),
	jar,
];

if (import.meta.main) {
	const { values } = parseArgs({ options: { main: { type: "string" }, jar: { type: "string" }, out: { type: "string" }, help: { type: "boolean" } } });

	if (values.help === true) {
		console.log(USAGE);
		process.exit(0);
	}

	const main = resolve(values.main ?? MAIN);
	const jar = resolve(values.jar ?? join(main, "versions", VERSION, `${VERSION}.jar`));
	const out = resolve(values.out ?? GAME_FILES_DIRECTORY);
	const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(VanillaManifest))(readFileSync(join(main, "versions", VANILLA, `${VANILLA}.json`), "utf8"));

	const archive = Zip.read(readFileSync(jar));

	rmSync(out, { recursive: true, force: true });

	const count = extractGameFiles(archive, out);
	// The generator deletes whatever else is in its output directory, so it gets one of its own.
	const generated = join(out, "generated");

	mkdirSync(generated);

	const result = Bun.spawnSync([process.env["JAVA"] ?? "java", "-Xmx1500M", "-cp", generatorClasspath(main, manifest, jar).join(":"), "net.minecraft.data.Main", "--reports", "--output", generated], {
		cwd: generated,
		stdout: "ignore",
		stderr: "inherit",
	});

	if (!result.success) throw new Error("the data generator failed; set JAVA to a Java 21 binary");

	console.log(`copied ${count} files of ${jar} to ${out}, and the data generator's reports to ${join(generated, "reports")}`);
}
