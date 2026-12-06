import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { Effect, Result } from "effect";
import { restartClient } from "../src/client-restart.ts";

/** A checkout whose tools/mc.sh writes its arguments to `args` and then runs `body`. */
const checkout = (body: string) => {
	const root = mkdtempSync(join(tmpdir(), "client-restart-"));

	mkdirSync(join(root, "tools"));
	writeFileSync(join(root, "tools", "mc.sh"), `#!/usr/bin/env bash\necho "$*" > ${join(root, "args")}\n${body}\n`);

	return root;
};

const restart = (root: string) => Effect.runPromise(Effect.result(restartClient(root, fixtureSet({ name: "lamo_t" }))).pipe(Effect.provide(BunServices.layer)));

test("the set's client is restarted with tools/mc.sh restart-client", async () => {
	const root = checkout("exit 0");

	expect(Result.isSuccess(await restart(root))).toBe(true);
	expect(readFileSync(join(root, "args"), "utf8").trim()).toBe("--set lamo_t restart-client");
});

test("a restart that exits nonzero fails with the end of what it said", async () => {
	const result = await restart(checkout("echo 'lamo_p did not join' >&2; exit 3"));

	expect(Result.isFailure(result) && result.failure.reason).toBe("restarting the client of set lamo_t (tools/mc.sh --set lamo_t restart-client) failed: exit 3: lamo_p did not join");
});
