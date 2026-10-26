import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { checkInstance, compareVersions, failed, type Mod, modsInJar, parseVersion, problemsOf, satisfies } from "../src/check-mods.ts";
import { zipOf } from "../src/testing/zip-fixture.ts";
import { Zip } from "../src/zip.ts";

const jar = (meta: Mod["meta"], nested: ReadonlyArray<readonly [string, Buffer]> = []): Buffer =>
	zipOf([["fabric.mod.json", Buffer.from(JSON.stringify({ schemaVersion: 1, ...meta }))], ...nested]);

const version = gs.fromRegex("[0-9]{1,3}(\\.[0-9]{1,3}){0,3}(-[a-z]{1,4})?(\\+[a-z0-9]{1,4})?", { fullmatch: true });

test("a zip's files come back as they went in, stored or deflated", () => {
	hegel.test((tc) => {
		const files = tc.draw(gs.arrays(gs.tuples(gs.fromRegex("[a-z]{1,6}(/[a-z]{1,6}){0,2}\\.[a-z]{1,3}", { fullmatch: true }), gs.binary({ maxSize: 200 })), { maxSize: 5, unique: true }));
		const unique = [...new Map(files).entries()];

		for (const deflate of [true, false]) {
			const zip = Zip.read(zipOf(unique, deflate));

			expect(zip.names).toEqual(unique.map(([name]) => name));

			for (const [name, data] of unique) expect(Buffer.from(zip.file(name)).equals(Buffer.from(data))).toBe(true);
		}
	});
});

test("version order is a total order that ignores build metadata and puts pre-releases first", () => {
	hegel.test((tc) => {
		const [one, other, third] = [tc.draw(version), tc.draw(version), tc.draw(version)].map(parseVersion);

		if (one === undefined || other === undefined || third === undefined) return;

		expect(compareVersions(one, other) + compareVersions(other, one)).toBe(0);
		expect(compareVersions(one, one)).toBe(0);

		if (compareVersions(one, other) <= 0 && compareVersions(other, third) <= 0) expect(compareVersions(one, third)).toBeLessThanOrEqual(0);
	});

	expect(compareVersions(parseVersion("1.2.3-beta+build"), parseVersion("1.2.3"))).toBe(-1);
	expect(compareVersions(parseVersion("1.2"), parseVersion("1.2.0+x"))).toBe(0);
});

test("requirements mean what Fabric's version predicates mean", () => {
	expect(satisfies("0.19.5", ">=0.19.0")).toBe(true);
	expect(satisfies("0.19.5", ["<0.10", ">=0.19 <0.20"])).toBe(true);
	expect(satisfies("1.21.11", "1.21.x")).toBe(true);
	expect(satisfies("1.22.0", "1.21.x")).toBe(false);
	expect(satisfies("1.4.7", "~1.4.2")).toBe(true);
	expect(satisfies("1.5.0", "~1.4.2")).toBe(false);
	expect(satisfies("2.0.0", "^1.2")).toBe(false);
	expect(satisfies("3.0.0", "*")).toBe(true);
	expect(satisfies("1.0.0", ">1.0.0")).toBe(false);
});

test("a mod nested in a jar is read with where it came from, and its dependencies are noted, not failed", async () => {
	const inner = jar({ id: "inner", version: "1.0.0", depends: { absent: "*" } });
	const outer = jar({ id: "outer", version: "2.0.0", jars: [{ file: "META-INF/jars/inner-1.0.0.jar" }] }, [["META-INF/jars/inner-1.0.0.jar", inner]]);
	const mods = await Effect.runPromise(modsInJar(outer, "outer.jar"));

	expect(mods.map((mod) => [mod.meta.id, mod.origin])).toEqual([["outer", "outer.jar"], ["inner", "outer.jar > inner-1.0.0.jar"]]);
	expect(problemsOf(mods)).toEqual(["note (nested, Loader skips it) absent *  needed by inner (outer.jar > inner-1.0.0.jar)"]);
});

test("missing and mismatched dependencies, breaks and duplicate ids are each reported", async () => {
	const jars: ReadonlyArray<readonly [string, Mod["meta"]]> = [
		["a.jar", { id: "a", version: "1.0.0", depends: { b: "*", minecraft: "1.20.x", fabricloader: ">=0.19" }, breaks: { c: "<2" }, provides: ["alias"] }],
		["c.jar", { id: "c", version: "1.5.0" }],
		["c2.jar", { id: "c", version: "3.0.0" }],
	];

	const mods = (await Promise.all(jars.map(([name, meta]) => Effect.runPromise(modsInJar(jar(meta), name))))).flat();

	expect(problemsOf(mods)).toEqual([
		"duplicate id c (c2.jar)",
		"MISSING b *  needed by a (a.jar)",
		"VERSION minecraft 1.21.11 !~ 1.20.x  needed by a",
		"BREAKS a breaks c 1.5.0 (rule <2)",
	]);
});

test("a fabric.mod.json with a raw newline inside a string is read, as the loader reads it", async () => {
	const raw = zipOf([["fabric.mod.json", Buffer.from('{"id":"x","version":"1","name":"two\nlines"}')]]);

	expect((await Effect.runPromise(modsInJar(raw, "x.jar"))).map((mod) => mod.meta.id)).toEqual(["x"]);
});

test("an instance's report counts its top-level and nested mods and fails only on problems that are not notes", async () => {
	const instance = mkdtempSync(join(tmpdir(), "check-mods-"));

	mkdirSync(join(instance, "mods"));
	writeFileSync(join(instance, "mods", "a.jar"), jar({ id: "a", version: "1", depends: { gone: "*" } }));
	writeFileSync(join(instance, "mods", "readme.txt"), "not a jar");

	const report = await Effect.runPromise(checkInstance(instance).pipe(Effect.provide(BunServices.layer)));

	expect([report.topLevel, report.total, failed(report)]).toEqual([1, 1, true]);
	expect(failed({ ...report, problems: ["note (nested, Loader skips it) x"] })).toBe(false);
});

test("an instance with no mods folder has no mods", async () => {
	const report = await Effect.runPromise(checkInstance(mkdtempSync(join(tmpdir(), "check-mods-"))).pipe(Effect.provide(BunServices.layer)));

	expect([report.topLevel, report.total, failed(report)]).toEqual([0, 0, false]);
});
