import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { compareSets, masked } from "../src/compare/sets.ts";
import { fixtureCheckout } from "../src/testing/fixture-checkout.ts";

const compare = (files: ReadonlyMap<string, string>, environment: Readonly<Record<string, string>> = {}) =>
	compareSets(fixtureCheckout(files), environment).pipe(Effect.provide(BunServices.layer), Effect.runPromise);

test("on settings files as they are written, site_env.py and site.ts read the same sets, with or without the environment overriding", async () => {
	expect(await compare(new Map())).toEqual([]);
	expect(await compare(new Map(), { MC_SERVER_PORT: "1", MC_PLAYER: "someone", UNRELATED: "x" })).toEqual([]);
});

test("a word split inside quotes of an ssh command stays whole in site_env.py (shlex) and is split on spaces in site.ts, as tools/mc.sh splits it", async () => {
	const differences = await compare(new Map([["run/site.env", "MC_SERVER_SSH=\"ssh -o 'ProxyCommand=a b' host\"\n"]]));

	expect(differences.map((difference) => `${difference.set} ${difference.field}`)).toEqual(["lamo serverSsh"]);
});

test("a port out of range is accepted by site_env.py and refused by site.ts, which parses it where the file is read", async () => {
	const differences = await compare(new Map([["run/site.env", "MC_RCON_PORT=70000\n"]]));

	expect(differences.map((difference) => `${difference.set} ${difference.field}`)).toEqual(["lamo refused"]);
});

test("shell escapes, adjacent quoted pieces and open quotes are read as site_env.py reads them", async () => {
	const lines = ["MC_X=a\\ b", 'MC_X="a\\nb"', "MC_X='a'\"b\"", 'MC_X="a\\"b\\\\c"', "MC_X=a   b", "MC_X=''", 'MC_X="abc', "MC_X='abc", "MC_X=abc\\"];

	for (const line of lines) expect(await compare(new Map([["run/site.env", `${line}\n`]]))).toEqual([]);
});

test("settings are shown with passwords and tokens hashed away", () => {
	const shown = masked({ MC_RCON_PASSWORD: "hunter2", MC_CLIENT_TOKEN: "tok en", MC_PLAYER: "lamo" });

	expect(JSON.stringify(shown)).not.toMatch(/hunter2|tok en/);
	expect(shown["MC_PLAYER"]).toBe("lamo");
});

test("settings files written with any quoting and comments are read the same by both", async () => {
	const line = gs.composite((tc) => {
		const name = tc.draw(gs.fromRegex("MC_[A-Z]{1,6}", { fullmatch: true }));
		const bare = tc.draw(gs.fromRegex("[A-Za-z0-9_./:@%+=-]{0,12}", { fullmatch: true }));
		const spaced = tc.draw(gs.text({ maxSize: 12, alphabet: "ab c_" }));
		const comment = tc.draw(gs.sampledFrom(["", "  # a comment", " #x=y"]));
		const value = tc.draw(gs.sampledFrom([bare, `'${spaced}'`, `"${spaced}"`]));
		const soup = tc.draw(gs.text({ maxSize: 10, alphabet: "ab '\"\\#" }));

		return `${name}=${tc.draw(gs.sampledFrom([value + comment, soup]))}`;
	});

	await hegel.testAsync(
		async (tc) => {
			const text = `${tc.draw(gs.arrays(line, { maxSize: 5 })).join("\n")}\n`;

			expect(await compare(new Map([["run/site.env", text]]))).toEqual([]);
		},
		{ testCases: 25 },
	);
}, 120_000);
