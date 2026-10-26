import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { mapsOf } from "../../src/server/app.ts";
import { mapDirOf, mapFile } from "../../src/server/bluemap.ts";

const work = mkdtempSync(join(tmpdir(), "bluemap-test-"));

const maps = join(work, "server", "bluemap", "web", "maps");

beforeAll(() => {
	mkdirSync(join(maps, "task", "tiles", "1", "x0"), { recursive: true });
	mkdirSync(join(maps, "arena"), { recursive: true });
	writeFileSync(join(maps, "task", "settings.json"), "{}");
	writeFileSync(join(maps, "task", "tiles", "1", "x0", "z0.png"), "png");
	writeFileSync(join(work, "secret.png"), "secret");
	symlinkSync(join(work, "secret.png"), join(maps, "arena", "settings.json"));
	symlinkSync(join(maps, "task", "tiles"), join(maps, "arena", "tiles"));
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

test("a set's maps are read on this host only, from its server directory", () => {
	const sets = [fixtureSet({ name: "here", serverDir: work }), fixtureSet({ name: "remote", serverDir: work, serverSsh: ["ssh", "elsewhere"] })];

	expect(mapsOf(sets, (set) => mapDirOf(set, "/repo"))).toEqual(new Map([["here", maps]]));
	expect(mapDirOf(fixtureSet({ name: "lamo" }), "/repo")).toBe("/repo/server/bluemap/web/maps");
});

test("a map's files are served, and a missing file or one reached through a symlink is not", () => {
	expect(new TextDecoder().decode(mapFile(maps, "task/tiles/1/x0/z0.png"))).toBe("png");
	expect(mapFile(maps, "task/tiles/1/x0/z1.png")).toBeUndefined();
	expect(mapFile(maps, "arena/settings.json")).toBeUndefined();
	expect(mapFile(maps, "arena/tiles/1/x0/z0.png")).toBeUndefined();
});
