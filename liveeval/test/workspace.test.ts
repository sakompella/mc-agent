import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");

const workspacePackages = ["liveeval", "run-viewer", "tools"];

test("every workspace package and Foldkit load the same copy of effect", () => {
	const foldkit = realpathSync(Bun.resolveSync("foldkit", resolve(root, "run-viewer")));
	const copies = [...workspacePackages.map((dir) => resolve(root, dir)), foldkit].map((from) => realpathSync(Bun.resolveSync("effect", from)));

	expect(new Set(copies).size).toBe(1);
});
