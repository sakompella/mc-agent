import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { compareSets } from "../src/compare/sets.ts";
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

test("spaces inside an unquoted value are kept by site.ts and squeezed to one by site_env.py", async () => {
	const differences = await compare(new Map([["run/site.env", "MC_NOTE=a   b\n"]]));

	expect(differences.map((difference) => `${difference.set} ${difference.field}`)).toEqual(["lamo settings"]);
});

test("a difference never shows a password or a token", async () => {
	const differences = await compare(new Map([["run/site.env", "MC_RCON_PASSWORD=hunter2   x\nMC_CLIENT_TOKEN=tok  en\n"]]));

	expect(differences.map((difference) => difference.field)).toContain("settings");
	expect(JSON.stringify(differences)).not.toMatch(/hunter2|tok {2}en|tok en/);
});

test("settings files written with any quoting and comments are read the same by both", async () => {
	const line = gs.composite((tc) => {
		const name = tc.draw(gs.fromRegex("MC_[A-Z]{1,6}", { fullmatch: true }));
		const bare = tc.draw(gs.fromRegex("[A-Za-z0-9_./:@%+=-]{0,12}", { fullmatch: true }));
		const spaced = tc.draw(gs.text({ maxSize: 12, alphabet: "ab c_" }));
		const comment = tc.draw(gs.sampledFrom(["", "  # a comment", " #x=y"]));
		const value = tc.draw(gs.sampledFrom([bare, `'${spaced}'`, `"${spaced}"`]));

		return `${name}=${value}${comment}`;
	});

	await hegel.testAsync(
		async (tc) => {
			const text = `${tc.draw(gs.arrays(line, { maxSize: 5 })).join("\n")}\n`;

			expect(await compare(new Map([["run/site.env", text]]))).toEqual([]);
		},
		{ testCases: 25 },
	);
}, 120_000);
