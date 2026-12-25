import { expect, test } from "bun:test";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { Effect, Redacted } from "effect";
import { fixtureCheckout } from "../src/testing/fixture-checkout.ts";
import { ConfigInvalid, type Environment, parseSettings, Sets, withEnvironment } from "../src/site.ts";

const key = gs.fromRegex("[A-Z][A-Z0-9_]{0,10}", { fullmatch: true });

const quoted = gs.composite((tc) => {
	const style = tc.draw(gs.sampledFrom(["bare", "single", "double"] as const));
	const value = tc.draw(gs.fromRegex("[A-Za-z0-9_./:@%+=-]{0,12}", { fullmatch: true }));
	const spaced = tc.draw(gs.text({ maxSize: 20, alphabet: "ab c_" }));

	const forms = { bare: { text: value, value }, single: { text: `'${spaced}'`, value: spaced }, double: { text: `"${spaced}"`, value: spaced } };

	return forms[style];
});

test("a KEY=value line gives its value however it is quoted, with or without a comment after it", () => {
	hegel.test((tc) => {
		const name = tc.draw(key);
		const { text, value } = tc.draw(quoted);
		const comment = tc.draw(gs.sampledFrom(["", "  # a comment", " #x=y"]));
		const settings = Effect.runSync(parseSettings("lamo", "site.env", `${name}=${text}${comment}\n`));

		expect(settings.get(name)).toBe(value);
	});
});

test("a # inside a word is part of it, as the shell reads it", () => {
	const settings = Effect.runSync(parseSettings("lamo", "site.env", "MC_A=ab#cd\nMC_B='x'#y # a comment\nMC_C= # a comment\nMC_D=#ef\n"));

	expect([...settings]).toEqual([
		["MC_A", "ab#cd"],
		["MC_B", "x#y"],
		["MC_C", ""],
		["MC_D", "#ef"],
	]);
});

test("lines that are not plain KEY=value are not settings", () => {
	const settings = Effect.runSync(parseSettings("lamo", "site.env", "# MC_A=1\nm5_ssh() { ssh x; }\nlower=1\n  MC_B=2\nexport MC_C=3\nMC_D=4\n"));

	expect([...settings]).toEqual([["MC_D", "4"]]);
});

test("a line ends where Python's splitlines ends it", () => {
	const PYTHON_BREAKS = [0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029];

	const codes = [
		...Array(0x180).keys(),
		...Array(0x100)
			.keys()
			.map((offset) => 0x2000 + offset),
		0x3000,
	].filter((code) => ![0x22, 0x27, 0x5c].includes(code));

	const breaks = codes.filter((code) => Effect.runSync(parseSettings("lamo", "site.env", `MC_A=1${String.fromCharCode(code)}MC_B=2\n`)).has("MC_B"));

	expect(breaks).toEqual(PYTHON_BREAKS);
});

test("the environment overrides the keys the file has and any MC_ key, and no other", () => {
	hegel.test((tc) => {
		const names = gs.sampledFrom(["MC_A", "MC_B", "MC_NEW", "OTHER", "NOT_IN_FILE"]);
		const values = gs.text({ maxSize: 5, alphabet: "xyz" });
		const file = new Map(tc.draw(gs.arrays(gs.tuples(gs.sampledFrom(["MC_A", "MC_B", "OTHER"]), values), { maxSize: 4 })));
		const environment: Environment = Object.fromEntries(tc.draw(gs.arrays(gs.tuples(names, values), { maxSize: 5 })));
		const settings = withEnvironment(file, environment);

		for (const name of ["MC_A", "MC_B", "MC_NEW", "OTHER", "NOT_IN_FILE"]) {
			const overridden = environment[name] !== undefined && (file.has(name) || name.startsWith("MC_"));

			expect(settings.get(name)).toBe(overridden ? environment[name] : file.get(name));
		}
	});
});

const withSets = <A, E>(environment: Environment, program: Effect.Effect<A, E, Sets>, root = fixtureCheckout()): Promise<A> =>
	program.pipe(Effect.provide(Sets.layer(root, environment)), Effect.provide(BunServices.layer), Effect.runPromise);

test("without LAMO_SET the set is the default one, from run/site.env, with the bridge every program finds without flags", async () => {
	const set = await withSets(
		{},
		Effect.flatMap(Sets, (sets) => sets.selected),
	);

	expect(set).toMatchObject({
		name: "lamo",
		player: "lamo",
		serverHost: "10.0.0.1",
		serverPort: 25565,
		rconPort: 25575,
		bridgeUrl: "http://127.0.0.1:8766",
		serverSsh: ["ssh", "-o", "ConnectTimeout=10", "me@host"],
	});
	expect(set.bridgeTokenFile?.endsWith("/run/bridge-token")).toBe(true);
	expect(set.rconPassword === undefined ? undefined : Redacted.value(set.rconPassword)).toBe("a b");
});

test("a named set has its player and bridge from its own file, and nothing from the default set's", async () => {
	const set = await withSets(
		{ LAMO_SET: "lamo_b" },
		Effect.flatMap(Sets, (sets) => sets.selected),
	);

	expect(set).toMatchObject({ name: "lamo_b", player: "lamo_b", serverHost: "127.0.0.1", serverPort: 25566, bridgeUrl: "http://127.0.0.1:8767", bridgeTokenFile: "/t/b.token" });
	expect(set.rconPassword).toBeUndefined();
});

test("a named set without MC_CLIENT_PORT is a server only: it has no bridge and needs no client settings", async () => {
	const root = fixtureCheckout(new Map([["run/sets/lamo_f.env", "MC_SERVER_PORT=25571\nMC_PLAYER=lamo_f\nMC_REPLAY_PORT=35571\n"]]));

	const set = await withSets(
		{},
		Effect.flatMap(Sets, (sets) => sets.named("lamo_f")),
		root,
	);

	expect(set).toMatchObject({ name: "lamo_f", serverPort: 25571, replayPort: 35571, bridgeUrl: undefined, bridgeTokenFile: undefined });
});

test("LAMO_SET names the default set as well as leaving it out", async () => {
	const [named, left] = await withSets(
		{},
		Effect.gen(function* () {
			const sets = yield* Sets;

			return [yield* sets.named("lamo"), yield* sets.selected];
		}),
	);

	expect(named).toEqual(left);
});

test("the environment overrides a set file", async () => {
	const address = await withSets(
		{ LAMO_SET: "lamo_b", MC_SERVER_PORT: "1" },
		Effect.flatMap(Sets, (sets) => sets.server("lamo_b")),
	);

	expect(address).toEqual({ host: "127.0.0.1", port: 1 });
});

test("the sets are the default one and each set file", async () => {
	expect(
		await withSets(
			{},
			Effect.flatMap(Sets, (sets) => sets.names),
		),
	).toEqual(["lamo", "lamo_b", "lamo_c"]);
});

test("a set that cannot be read says which set, which file and which key", async () => {
	const failures = await withSets(
		{},
		Effect.gen(function* () {
			const sets = yield* Sets;

			return [yield* Effect.flip(sets.named("lamo_d")), yield* Effect.flip(sets.named("lamo_c"))];
		}),
	);

	expect(failures[0]).toBeInstanceOf(ConfigInvalid);
	expect(failures[0]).toMatchObject({ set: "lamo_d" });
	expect(failures[0]?.file.endsWith("run/sets/lamo_d.env")).toBe(true);
	expect(failures[1]).toMatchObject({ set: "lamo_c", key: "MC_CLIENT_TOKEN_FILE" });
});

test("a LAMO_SET that is not a plain word is refused", async () => {
	for (const name of ["../site", "a-b", "a".repeat(17), "a b"]) {
		const failure = await withSets({ LAMO_SET: name }, Effect.flip(Effect.flatMap(Sets, (sets) => sets.selectedName)));

		expect(failure).toBeInstanceOf(ConfigInvalid);
		expect(failure).toMatchObject({ key: "LAMO_SET" });
	}
});

test("a port that is not a port is refused with its key", async () => {
	const failure = await withSets({ MC_RCON_PORT: "70000" }, Effect.flip(Effect.flatMap(Sets, (sets) => sets.named("lamo"))));

	expect(failure).toBeInstanceOf(ConfigInvalid);
	expect(failure).toMatchObject({ key: "MC_RCON_PORT" });
});

test("a set's control lease is the number MC_CONTROL_LEASE_MS gives, absent by default, and anything but 1 to 5000 is refused with its key", async () => {
	const lease = (environment: Environment) => withSets(environment, Effect.flatMap(Sets, (sets) => sets.named("lamo")).pipe(Effect.map((set) => set.controlLeaseMs)));

	expect(await lease({})).toBeUndefined();
	expect(await lease({ MC_CONTROL_LEASE_MS: "2500" })).toBe(2500);

	for (const text of ["0", "5001", "2.5", "slow"]) {
		const failure = await withSets({ MC_CONTROL_LEASE_MS: text }, Effect.flip(Effect.flatMap(Sets, (sets) => sets.named("lamo"))));

		expect(failure).toMatchObject({ key: "MC_CONTROL_LEASE_MS" });
	}
});

test("`site.ts address` prints the selected set's server as JSON, and stops with a message for a set it cannot read", () => {
	const run = (environment: Record<string, string>) => Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "site.ts"), "address"], { env: { PATH: process.env["PATH"] ?? "", ...environment } });
	const address = run({ MC_SERVER_HOST: "10.1.2.3", MC_SERVER_PORT: "7" });
	const refused = run({ LAMO_SET: "nope" });

	expect(JSON.parse(address.stdout.toString())).toEqual({ set: "lamo", host: "10.1.2.3", port: 7 });
	expect(refused.exitCode).toBe(1);
	expect(refused.stderr.toString()).toContain("nope");
});
