import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { Duration, Effect } from "effect";
import { Remote, RemoteFailed } from "../src/remote.ts";
import { fixtureSet } from "../src/testing/fixture-set.ts";
import type { GameSet } from "../src/site.ts";

const directory = mkdtempSync(join(tmpdir(), "remote-test-"));

const ssh = join(directory, "ssh");

writeFileSync(ssh, '#!/bin/sh\nprintf "%s args: %s" "$#" "$1"\n');

chmodSync(ssh, 0o755);

const using = <A, E>(set: GameSet, program: Effect.Effect<A, E, Remote>, timeout?: Duration.Input): Promise<A> =>
	program.pipe(Effect.provide(Remote.layer(set, timeout)), Effect.provide(BunServices.layer), Effect.runPromise);

test("a host without an ssh command runs in a local shell, and a nonzero exit is a result", async () => {
	const result = await using(
		fixtureSet(),
		Effect.flatMap(Remote, (remote) => remote.run("server", "printf out; printf err >&2; exit 3")),
	);

	expect(result).toEqual({ stdout: "out", stderr: "err", exitCode: 3 });
});

test("a host with an ssh command gets the command as the one argument after the ssh words", async () => {
	const result = await using(
		fixtureSet({ clientSsh: [ssh, "-o", "ConnectTimeout=10"] }),
		Effect.flatMap(Remote, (remote) => remote.run("client", "echo 'a b'")),
	);

	expect(result.stdout).toBe("3 args: -o");
});

test("a command that outlasts the timeout is RemoteFailed", async () => {
	const failure = await using(
		fixtureSet(),
		Effect.flatMap(Remote, (remote) => Effect.flip(remote.run("server", "sleep 5"))),
		Duration.millis(100),
	);

	expect(failure).toBeInstanceOf(RemoteFailed);
	expect(failure).toMatchObject({ host: "server", stderr: "timed out" });
});

test("a file that is not there is RemoteFailed with the exit code and what the host said", async () => {
	const failure = await using(
		fixtureSet(),
		Effect.flatMap(Remote, (remote) => Effect.flip(remote.read("server", join(directory, "missing")))),
	);

	expect(failure).toBeInstanceOf(RemoteFailed);
	expect(failure).toMatchObject({ exitCode: 1 });
	expect(failure.stderr).toContain("missing");
});

test("a file is read back whatever its name and its text", async () => {
	await hegel.testAsync(
		async (tc) => {
			const name = tc.draw(gs.text({ minSize: 1, maxSize: 12, excludeCharacters: "/\0", codec: "utf-8" })).replace(/^\.+$/, "dots");
			const text = tc.draw(gs.text({ maxSize: 40, excludeCharacters: "\0" }));
			const path = join(directory, name);

			await Bun.write(path, text);

			const read = await using(
				fixtureSet(),
				Effect.flatMap(Remote, (remote) => remote.read("server", path)),
			);

			expect(read).toBe(text);
		},
		{ testCases: 25 },
	);
}, 120_000);
