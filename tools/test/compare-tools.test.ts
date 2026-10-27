import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { compareTools } from "../src/compare/tools.ts";
import { fixtureLauncher } from "../src/testing/fixture-launcher.ts";

const REPO = resolve(import.meta.dir, "..", "..");

/** A checkout holding the repo's tracked server, client and tools files, the fixture's settings and launcher manifests, an instance, and a world and a cache nobody may read. */
const checkout = (): string => {
	const root = fixtureLauncher();
	const copy = Bun.spawnSync(["bash", "-c", `cd ${REPO} && git ls-files -z server client tools | xargs -0 -I{} cp --parents {} ${root}/`]);

	if (copy.exitCode !== 0) throw new Error(copy.stderr.toString());

	for (const git of [
		["init", "-q"],
		["add", "-A", "server", "client", "tools"],
	])
		Bun.spawnSync(["git", ...git], { cwd: root });

	for (const modules of ["node_modules", "tools/node_modules"]) if (existsSync(join(REPO, modules))) Bun.spawnSync(["ln", "-s", join(REPO, modules), join(root, modules)]);

	mkdirSync(join(root, "server", "world", "region"), { recursive: true });
	writeFileSync(join(root, "server", "world", "region", "r.0.0.mca"), "x");
	mkdirSync(join(root, "client", "sodium-min", "mods"), { recursive: true });
	mkdirSync(join(root, "cache", "locked"), { recursive: true });
	chmodSync(join(root, "cache", "locked"), 0o000);

	return root;
};

test("the tools are compared in scratch copies: the checkout is not written and what is not tracked is not read", async () => {
	const root = checkout();

	try {
		const differences = await Effect.runPromise(compareTools(root, [undefined]));

		expect(differences).toEqual([]);
		expect(existsSync(join(root, "client", "main", "versions", "1.21.11", "1.21.11.json"))).toBe(true);
		expect(existsSync(join(root, "client", "launch_cmd.txt"))).toBe(false);
	} finally {
		chmodSync(join(root, "cache", "locked"), 0o700);
	}
}, 120_000);

test("a difference between the two tools is reported with where it is", async () => {
	const root = checkout();

	try {
		writeFileSync(join(root, "tools", "src", "check-mods.ts"), 'console.log("different");\n');
		mkdirSync(join(root, "client", "sodium-min", "mods"), { recursive: true });

		const differences = await Effect.runPromise(compareTools(root, [undefined]));

		expect(differences.map((difference) => [difference.case, difference.field])).toContainEqual(["check-mods default", "stdout"]);
	} finally {
		chmodSync(join(root, "cache", "locked"), 0o700);
	}
}, 120_000);
