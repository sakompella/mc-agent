import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { argumentFile, guardPlan, hiddenCommand } from "../src/hidden-client.ts";
import { prepareHuman } from "../src/human-client.ts";
import { buildLaunch, CLIENT_JVM, FabricManifest, launchCommand, rulesAllow, VanillaManifest } from "../src/make-launch-cmd.ts";
import { Sets } from "../src/site.ts";
import { FABRIC_MANIFEST, fixtureLauncher, VANILLA_MANIFEST } from "../src/testing/fixture-launcher.ts";

const vanilla = Schema.decodeUnknownSync(VanillaManifest)(VANILLA_MANIFEST);

const fabric = Schema.decodeUnknownSync(FabricManifest)(FABRIC_MANIFEST);

const INPUTS = { main: "/m", java: "/jdk/bin/java", vanilla, fabric, workDir: "/work", server: "host:25565", username: "lamo", gcLog: "/logs/gc.log" };

const after = (command: ReadonlyArray<string>, flag: string): string | undefined => command[command.indexOf(flag) + 1];

const withServices = <A, E>(
	root: string,
	environment: Readonly<Record<string, string>>,
	program: Effect.Effect<A, E, Sets | BunServices.BunServices | import("effect/http").HttpClient.HttpClient>,
): Promise<A> => program.pipe(Effect.provide(Sets.layer(root, environment)), Effect.provide(FetchHttpClient.layer), Effect.provide(BunServices.layer), Effect.runPromise);

test("the last rule that matches decides, a rule that names another OS or feature does not match, and no rules allow", () => {
	expect(rulesAllow(undefined, {})).toBe(true);
	expect(rulesAllow([{ action: "allow", os: { name: "windows" } }], {})).toBe(false);
	expect(rulesAllow([{ action: "allow" }, { action: "disallow", os: { name: "osx" } }], {})).toBe(false);
	expect(rulesAllow([{ action: "allow", os: { name: "osx", arch: "x86" } }], {})).toBe(false);
	expect(rulesAllow([{ action: "allow", features: { is_quick_play_multiplayer: true } }], {})).toBe(false);
	expect(rulesAllow([{ action: "allow", features: { is_quick_play_multiplayer: true } }], { is_quick_play_multiplayer: true })).toBe(true);
});

test("the command takes the version JSONs' arguments for this OS and fills in the launcher's values", () => {
	const command = launchCommand(INPUTS);

	expect(command.slice(0, 8)).toEqual(["/jdk/bin/java", ...CLIENT_JVM, "-Xlog:gc*:file=/logs/gc.log:time,uptime,level,tags:filecount=3,filesize=10m"]);
	expect(command).toContain("-XstartOnFirstThread");
	expect(command).not.toContain("-XX:HeapDumpPath=x");
	expect(command).not.toContain("--demo");
	expect(command).toContain("-Dlog4j.configurationFile=/m/assets/log_configs/client-1.12.xml");
	expect(command.indexOf("net.fabricmc.loader.impl.launch.knot.KnotClient")).toBeLessThan(command.indexOf("--username"));
	expect([after(command, "--username"), after(command, "--gameDir"), after(command, "--quickPlayMultiplayer"), after(command, "--width")]).toEqual(["lamo", "/work", "host:25565", "854"]);
	expect(after(command, "-cp")).toBe(
		[
			"/m/libraries/org/lwjgl/lwjgl/3.3.3/lwjgl-3.3.3.jar",
			"/m/libraries/org/lwjgl/natives/osx.jar",
			"/m/libraries/net/fabricmc/fabric-loader/0.19.5/fabric-loader-0.19.5.jar",
			"/m/versions/fabric-1.21.11-0.19.5/fabric-1.21.11-0.19.5.jar",
		].join(":"),
	);
	expect(command.some((word) => word.includes("${"))).toBe(false);
});

test("without overrides the command quick-plays into the selected set's server as the player in client/player_name.txt", async () => {
	const root = fixtureLauncher();
	const command = await withServices(root, {}, buildLaunch(root, "/work"));

	expect([after(command, "--quickPlayMultiplayer"), after(command, "--username")]).toEqual(["10.0.0.1:25565", "lamo"]);
	expect(command[0]).toBe(join(homedir(), "Library/Java/JavaVirtualMachines/temurin-21.0.9/Contents/Home/bin/java"));
	expect(command[CLIENT_JVM.length + 1]).toContain(`file=${root}/run/logs/client-gc.log:`);
	expect(after(await withServices(root, { LAMO_SET: "lamo_b" }, buildLaunch(root, "/work")), "--quickPlayMultiplayer")).toBe("127.0.0.1:25566");
});

test("a human's command names its own directory, server, player and garbage-collection log, and nothing of the hidden client", async () => {
	const root = fixtureLauncher();
	const command = await withServices(root, {}, buildLaunch(root, "/human/instance", { server: "server:25565", username: "human_a", gcLog: "/human/gc.log" }));

	expect([after(command, "--username"), after(command, "--gameDir"), after(command, "--quickPlayMultiplayer")]).toEqual(["human_a", "/human/instance", "server:25565"]);
	expect(command.some((word) => word.includes("file=/human/gc.log:"))).toBe(true);
	expect(command.some((word) => word.includes("lamo.hidden") || word.includes("/run/"))).toBe(false);
});

test("the hidden command is headless, small, names its handshake file, and the title stage does not join a server", async () => {
	const command = launchCommand(INPUTS);
	const world = await Effect.runPromise(hiddenCommand(command, "world", "/hs"));
	const title = await Effect.runPromise(hiddenCommand(command, "title", "/hs"));

	expect(world.slice(0, 5)).toEqual(["/jdk/bin/java", "-Djava.awt.headless=true", "-Dapple.awt.UIElement=true", "-Dlamo.hidden=true", "-Dlamo.handshake=/hs"]);
	expect([after(world, "--width"), after(world, "--height")]).toEqual(["320", "240"]);
	expect(world).toContain("--quickPlayMultiplayer");
	expect(title).not.toContain("--quickPlayMultiplayer");
	expect(title).not.toContain("host:25565");
});

test("a launch command that is not for macOS, or asks for fullscreen, is refused", async () => {
	const refusal = (command: ReadonlyArray<string>) => Effect.runPromise(hiddenCommand(command, "world", "/hs").pipe(Effect.flip)).then((error) => error.message);

	expect(await refusal(["java", "--width", "1", "--height", "1"])).toContain("-XstartOnFirstThread");
	expect(await refusal([...launchCommand(INPUTS), "--fullscreen"])).toContain("fullscreen");
});

const withBridgeJar = (root: string, instance: string, instanceJar: string): string => {
	mkdirSync(join(root, "mod/build/libs"), { recursive: true });
	mkdirSync(join(root, "client", instance, "mods"), { recursive: true });
	writeFileSync(join(root, "mod/build/libs/lamo-0.1.0.jar"), "built");
	writeFileSync(join(root, "client", instance, "mods", "lamo-0.1.0.jar"), instanceJar);

	return root;
};

test("the guard runs the hidden command only when the instance holds the jar just built; the default set logs to run/logs", async () => {
	const stale = withBridgeJar(fixtureLauncher(), "sodium-min", "old");

	expect(await withServices(stale, {}, guardPlan(stale, "sodium-min", "world", { handshakeMs: 15_000 }).pipe(Effect.flip)).then((error) => error.message)).toContain("must hold exactly one lamo jar");

	const fresh = withBridgeJar(fixtureLauncher(), "sodium-min", "built");
	const plan = await withServices(fresh, {}, guardPlan(fresh, "sodium-min", "world", { handshakeMs: 15_000 }));
	const [program, ...rest] = plan.argv;

	expect(program).toBe(join(fresh, "tools/guard/guard"));
	expect(plan.cwd).toBe(join(fresh, "client", "sodium-min"));
	expect([after(rest, "--deadline-ms"), after(rest, "--handshake-ms")]).toEqual(["40000", "15000"]);
	expect(rest).not.toContain("--sample-ms");
	expect(after(rest, "--handshake-file")).toMatch(/\/logs\/hidden-client\/handshake-world-\d{8}-\d{6}$/);
	expect(rest.slice(rest.indexOf("--") + 1)[0]).toBe(join(homedir(), "Library/Java/JavaVirtualMachines/temurin-21.0.9/Contents/Home/bin/java"));
	expect(rest.some((word) => word.includes(`${fresh}/run/logs/client-gc.log`))).toBe(true);
});

test("a named set's hidden client is the player of its set and logs under run/client/<player>/logs", async () => {
	const root = withBridgeJar(fixtureLauncher(), "sodium-min", "built");
	const plan = await withServices(root, { LAMO_SET: "lamo_b" }, guardPlan(root, "sodium-min", "title", { deadlineMs: 0, sampleMs: 20, handshakeMs: 30_000 }));

	expect([after(plan.argv, "--deadline-ms"), after(plan.argv, "--sample-ms")]).toEqual(["0", "20"]);
	expect(after(plan.argv, "--username")).toBe("lamo_b");
	expect(plan.argv.some((word) => word.includes(`${root}/run/client/lamo_b/logs/client-gc.log`))).toBe(true);
	expect(plan.argv).not.toContain("--quickPlayMultiplayer");
});

test("a set with MC_CLIENT_LAUNCHER starts the guard on the launcher with one argument file that holds the game's whole command", async () => {
	const root = withBridgeJar(
		fixtureLauncher(new Map([["run/sets/lamo_b.env", "MC_SERVER_PORT=25566\nMC_PLAYER=lamo_b\nMC_CLIENT_PORT=8767\nMC_CLIENT_TOKEN_FILE=/t/b.token\nMC_CLIENT_LAUNCHER=/jdk/bin/lamo-client\n"]])),
		"sodium-min",
		"built",
	);

	const plan = await withServices(root, { LAMO_SET: "lamo_b" }, guardPlan(root, "sodium-min", "world", { deadlineMs: 0, handshakeMs: 30_000 }));
	const command = plan.argv.slice(plan.argv.indexOf("--") + 1);
	const file = join(root, "logs/hidden-client/launch-world-lamo_b.args");

	expect(command).toEqual(["/jdk/bin/lamo-client", `@${file}`]);
	expect(readFileSync(file, "utf8")).toContain('"--username"\n"lamo_b"\n');
	expect(readFileSync(file, "utf8")).toContain('"-Dlamo.hidden=true"');
});

test("an argument file quotes each argument on its own line and escapes backslashes and quotes", () => {
	expect(argumentFile(["a b", 'say "hi"', "C:\\x"])).toBe('"a b"\n"say \\"hi\\""\n"C:\\\\x"\n');
});

const sha512 = (text: string): string => createHash("sha512").update(text).digest("hex");

const humanRoot = (): string =>
	fixtureLauncher(
		new Map([
			["client/mods.json", JSON.stringify({ sodium: { file: "sodium.jar", url: "http://unused.invalid/s.jar", sha512: sha512("sodium") } })],
			["client/options.template.txt", "fov:0.5\nrenderDistance:6\n"],
		]),
	);

test("a human instance keeps the options a human changed and refuses a bridge in its mods", async () => {
	const root = humanRoot();
	const instance = join(root, "human", "instance");

	mkdirSync(join(instance, "mods"), { recursive: true });
	writeFileSync(join(instance, "mods", "sodium.jar"), "sodium");

	await withServices(root, {}, prepareHuman(root, instance));
	expect(readFileSync(join(instance, "options.txt"), "utf8")).toBe("fov:0.5\nrenderDistance:6\n");

	writeFileSync(join(instance, "options.txt"), "human changes");
	await withServices(root, {}, prepareHuman(root, instance));
	expect(readFileSync(join(instance, "options.txt"), "utf8")).toBe("human changes");

	writeFileSync(join(instance, "mods", "lamo.jar"), "bridge");
	expect(await withServices(root, {}, prepareHuman(root, instance).pipe(Effect.flip)).then((error) => error.message)).toContain("only Sodium");
});

test("Sodium is downloaded when missing, and a jar that does not match its checksum is refused", async () => {
	const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("sodium") });
	const wrong = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("other") });

	try {
		const [root, tampered] = [humanRoot(), humanRoot()];

		for (const [where, port] of [
			[root, server.port],
			[tampered, wrong.port],
		] as const) {
			writeFileSync(join(where, "client/mods.json"), JSON.stringify({ sodium: { file: "sodium.jar", url: `http://127.0.0.1:${port}/s.jar`, sha512: sha512("sodium") } }));
		}

		await withServices(root, {}, prepareHuman(root, join(root, "h")));
		expect(readFileSync(join(root, "h", "mods", "sodium.jar"), "utf8")).toBe("sodium");
		expect(await withServices(tampered, {}, prepareHuman(tampered, join(tampered, "h")).pipe(Effect.flip)).then((error) => error.message)).toContain("sha512 mismatch");
	} finally {
		await server.stop(true);
		await wrong.stop(true);
	}
});
