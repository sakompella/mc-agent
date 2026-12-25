import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { extractGameFiles } from "../src/game-files.ts";
import { zipOf } from "../src/testing/zip-fixture.ts";
import { Zip } from "../src/zip.ts";
import { GAME_FILES } from "./wiki-fixture.ts";

const filesBelow = (directory: string): string[] => readdirSync(directory, { recursive: true, withFileTypes: true }).flatMap((entry) => (entry.isFile() ? [join(entry.parentPath, entry.name)] : []));

const out = mkdtempSync(join(tmpdir(), "game-files-"));

afterAll(() => rmSync(out, { recursive: true }));

test("a jar entry whose name climbs out of the target is not written", () => {
	const names = ["data/minecraft/../../../climbed.json", "assets/minecraft/../up.json", "data/minecraft/recipe/a..b.json"];
	const target = join(out, "deep", "target");

	expect(extractGameFiles(Zip.read(zipOf(names.map((name) => [name, Buffer.from("{}")] as const))), target)).toBe(1);
	expect(filesBelow(out).map((path) => relative(out, path))).toEqual(["deep/target/data/minecraft/recipe/a..b.json"]);
	rmSync(join(out, "deep"), { recursive: true });
});

test("the game files of a client jar are copied in the jar's layout, and its code and other packs are left out", () => {
	const game = [...GAME_FILES].map(([path, text]) => [path, Buffer.from(text)] as const);

	const other = ["net/minecraft/client/main/Main.class", "META-INF/MANIFEST.MF", "assets/realms/lang/en_us.json", "data/c/tags/item/ingots.json", "pack.png"].map(
		(path) => [path, Buffer.from(path)] as const,
	);

	expect(extractGameFiles(Zip.read(zipOf([...other, ...game])), out)).toBe(game.length);
	expect(
		filesBelow(out)
			.map((path) => [relative(out, path), readFileSync(path, "utf8")])
			.toSorted(),
	).toEqual(game.map(([path, bytes]) => [path, bytes.toString("utf8")]).toSorted());
});
