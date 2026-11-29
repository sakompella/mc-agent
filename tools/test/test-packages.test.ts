import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { importingPackages, indexImports } from "../src/test-packages.ts";

let repo = "";

const write = (path: string, text: string): void => {
	mkdirSync(dirname(join(repo, path)), { recursive: true });
	writeFileSync(join(repo, path), text);
};

const git = (...args: string[]): void => {
	expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
};

beforeEach(() => {
	repo = mkdtempSync(join(tmpdir(), "test-packages-"));
	git("init", "-q");
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

test("a package is chosen when one of its modules reaches a changed file through other modules, a cycle included", () => {
	const imports = new Map([
		["sandbox/test/a.test.ts", ["sandbox/src/b.ts"]],
		["sandbox/src/b.ts", ["mcsdk/src/c.ts"]],
		["mcsdk/src/c.ts", ["sandbox/src/b.ts", "liveeval/specs/d.json"]],
		["tools/src/e.ts", ["core/src/f.ts"]],
	]);

	expect(importingPackages(imports, ["liveeval/specs/d.json"])).toEqual(new Set(["sandbox"]));
});

test("imports are read from the index: a JSON import across packages counts, a file deleted from the working tree is still read, and a deleted import is still named", () => {
	write("liveeval/specs/spec.json", "{}\n");
	write("sandbox/test/spec.test.ts", 'import spec from "../../liveeval/specs/spec.json";\n');
	write("core/src/gone.ts", 'import "../../tools/src/kept.ts";\n');
	write("tools/src/kept.ts", "export {};\n");
	write("testbots/src/user.ts", 'import "../../core/src/gone.ts";\n');
	git("add", ".");
	rmSync(join(repo, "core/src/gone.ts"));
	const imports = indexImports(repo);

	expect(importingPackages(imports, ["liveeval/specs/spec.json"])).toEqual(new Set(["sandbox"]));
	expect(importingPackages(imports, ["tools/src/kept.ts"])).toEqual(new Set(["core", "testbots"]));
});
