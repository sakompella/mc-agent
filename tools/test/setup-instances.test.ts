import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { buildInstance, INSTANCES, setupInstances } from "../src/setup-instances.ts";
import { fixtureClient, fixtureMods } from "../src/testing/fixture-client.ts";

const run = <A, E>(program: Effect.Effect<A, E, BunServices.BunServices | HttpClient.HttpClient>): Promise<A> =>
	program.pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(BunServices.layer), Effect.runPromise);

const options = (path: string): Readonly<Record<string, string>> =>
	Object.fromEntries(
		readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => line.includes(":"))
			.map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1)]),
	);

const cli = (root: string, args: ReadonlyArray<string>) => run(Command.runWith(setupInstances(root), { version: "0.0.0" })(args));

test("an instance holds its mods and the bridge jar, with the six-chunk distances and the camera's field of view", async () => {
	const root = fixtureClient();

	await run(buildInstance(root, "sodium-min"));

	const mods = fixtureMods();
	const instance = join(root, "client", "sodium-min");

	expect(readdirSync(join(instance, "mods")).toSorted()).toEqual([...INSTANCES["sodium-min"].mods.map((key) => mods[key]?.file ?? ""), "lamo-0.1.0.jar"].toSorted());
	expect(readFileSync(join(instance, "mods", "spark-1.0.jar"), "utf8")).toBe("the jar of spark");

	const chosen = options(join(instance, "options.txt"));

	expect([chosen["renderDistance"], chosen["simulationDistance"]]).toEqual(["6", "6"]);
	expect(70 + 40 * Number(chosen["fov"])).toBe(90);
});

test("the bridge config names the port, the token file and the loopback allowlist, and never a token", async () => {
	const root = fixtureClient();

	await run(buildInstance(root, "sodium-min"));

	const config = JSON.parse(readFileSync(join(root, "client", "sodium-min", "config", "lamo.json"), "utf8"));

	expect(config).toEqual({ port: 8766, token_file: join(root, "run", "bridge-token"), allow: ["127.0.0.0/8", "::1"] });
	expect(existsSync(join(root, "run", "bridge-token"))).toBe(false);
});

test("one instance builds elsewhere with its own port and token file", async () => {
	const root = fixtureClient();
	const dest = join(root, "set", "instance");

	await cli(root, ["--instance", "sodium-min", "--dest", dest, "--port", "8801", "--token-file", join(root, "set", "bridge-token")]);

	expect(JSON.parse(readFileSync(join(dest, "config", "lamo.json"), "utf8"))).toMatchObject({ port: 8801, token_file: join(root, "set", "bridge-token") });
	expect(existsSync(join(dest, "options.txt"))).toBe(true);
	expect(existsSync(join(root, "client", "sodium-min"))).toBe(false);
});

test("an explicit FPS cap draws continuously, and rebuilding without it restores defaults", async () => {
	const root = fixtureClient();
	const instance = join(root, "client", "sodium-min");

	await cli(root, ["--instance", "sodium-min", "--fps-limit", "60"]);

	expect(options(join(instance, "options.txt"))["maxFps"]).toBe("60");
	expect(JSON.parse(readFileSync(join(instance, "config", "lamo.json"), "utf8"))).toHaveProperty("render_on_demand", null);

	await cli(root, ["--instance", "sodium-min"]);

	expect(options(join(instance, "options.txt"))["maxFps"]).toBe("30");
	expect(JSON.parse(readFileSync(join(instance, "config", "lamo.json"), "utf8"))).not.toHaveProperty("render_on_demand");
});

test("invalid FPS caps fail before writing an instance", async () => {
	const root = fixtureClient();

	for (const fpsLimit of [0, 9, 251, 260, 60.5]) {
		expect(
			await run(buildInstance(root, "sodium-min", { fpsLimit })).then(
				() => "built",
				(error: { message: string }) => error.message,
			),
		).toContain("between 10 and 250");
	}

	expect(existsSync(join(root, "client", "sodium-min"))).toBe(false);
});

test("placement options need an instance, and a port must be a port", async () => {
	const root = fixtureClient();

	for (const args of [
		["--dest", "/tmp/x"],
		["--fps-limit", "60"],
		["--port", "8801"],
		["--token-file", "/tmp/t"],
	]) {
		expect(
			(
				await cli(root, args).then(
					() => "built",
					(error: { message: string }) => error.message,
				)
			).includes("need --instance"),
		).toBe(true);
	}

	expect(
		await cli(root, ["--instance", "sodium-min", "--port", "0"]).then(
			() => "built",
			(error: { message: string }) => error.message,
		),
	).toContain("between 1 and 65535");
	expect(existsSync(join(root, "client", "sodium-min"))).toBe(false);
});

test("no arguments builds every instance", async () => {
	const root = fixtureClient();

	await cli(root, []);

	expect(existsSync(join(root, "client", "sodium-min", "mods"))).toBe(true);
});

const served = (tamper: string | undefined) =>
	Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request) =>
			new Response(new URL(request.url).pathname.slice(1).startsWith(tamper ?? "\0") ? "tampered" : `the jar of ${new URL(request.url).pathname.slice(1).replace(/-1\.0\.jar$/, "")}`),
	});

test("a missing mod is downloaded into the cache", async () => {
	const server = served(undefined);

	try {
		const root = fixtureClient(
			fixtureMods((file) => `http://127.0.0.1:${server.port}/${file}`),
			false,
		);

		await run(buildInstance(root, "sodium-min"));
		expect(readFileSync(join(root, "client", "_mods_cache", "sodium-1.0.jar"), "utf8")).toBe("the jar of sodium");
		expect(readFileSync(join(root, "client", "sodium-min", "mods", "sodium-1.0.jar"), "utf8")).toBe("the jar of sodium");
	} finally {
		await server.stop(true);
	}
});

test("a jar with the wrong checksum is refused and not kept", async () => {
	const server = served("spark");

	try {
		const root = fixtureClient(
			fixtureMods((file) => `http://127.0.0.1:${server.port}/${file}`),
			false,
		);

		const outcome = await run(buildInstance(root, "sodium-min")).then(
			() => "built",
			(error: { message: string }) => error.message,
		);

		expect(outcome).toContain("sha512 mismatch for spark-1.0.jar");
		expect(existsSync(join(root, "client", "_mods_cache", "spark-1.0.jar"))).toBe(false);
	} finally {
		await server.stop(true);
	}
});
