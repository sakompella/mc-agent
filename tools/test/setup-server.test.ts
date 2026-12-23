import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { offlineUuid, propertiesEscape, setupServer, substitute } from "../src/setup-server.ts";
import type { Settings } from "../src/site.ts";

const SOURCE = resolve(import.meta.dir, "..", "..", "server");

const SITE = { MC_SERVER_HOST: "127.0.0.1", MC_SERVER_PORT: "25566", MC_RCON_PORT: "25576", MC_RCON_PASSWORD: "s3cret-for-tests" };

const settings = (values: Readonly<Record<string, string>>): Settings => new Map(Object.entries(values));

const freshDir = (): string => join(mkdtempSync(join(tmpdir(), "setup-server-")), "new", "server");

const run = <A, E>(program: Effect.Effect<A, E, FileSystem.FileSystem>): Promise<A> => program.pipe(Effect.provide(BunServices.layer), Effect.runPromise);

const setup = (dir: string, values: Readonly<Record<string, string>>) => run(setupServer(SOURCE, dir, settings(values)));

const failure = (dir: string, values: Readonly<Record<string, string>>): Promise<string> =>
	run(
		setupServer(SOURCE, dir, settings(values)).pipe(
			Effect.flip,
			Effect.map((error) => ("message" in error ? error.message : String(error))),
		),
	);

const text = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");

test("the RCON password comes from the values, in a file only its owner reads, and a missing key stops setup by name", async () => {
	const dir = freshDir();

	await setup(dir, SITE);
	expect(text(dir, "server.properties")).toContain("rcon.password=s3cret-for-tests");
	expect(statSync(join(dir, "server.properties")).mode & 0o777).toBe(0o600);

	const { MC_RCON_PASSWORD: _, ...without } = SITE;

	expect(await failure(join(dir, "other"), without)).toContain("MC_RCON_PASSWORD");
	expect(() => statSync(join(dir, "other"))).toThrow();
});

test("a second run changes nothing, even after Paper adds keys to server.properties; a changed value is written again with the same mode", async () => {
	const dir = freshDir();

	expect(await setup(dir, SITE)).toContain("server.properties");
	await Bun.write(join(dir, "server.properties"), `${text(dir, "server.properties")}difficulty=easy\nmax-tick-time=60000\n`);
	expect(await setup(dir, SITE)).toEqual([]);
	expect(await setup(dir, { ...SITE, MC_SERVER_PORT: "25570" })).toEqual(["server.properties", "plugins/BlueMap/webserver.conf"]);
	expect(statSync(join(dir, "server.properties")).mode & 0o777).toBe(0o600);
});

test("with MC_REPLAY_PORT Paper takes that port and BlueMap keeps its own", async () => {
	const dir = freshDir();

	await setup(dir, { ...SITE, MC_REPLAY_PORT: "35566" });
	expect(text(dir, "server.properties")).toContain("server-port=35566\n");
	expect(text(dir, "plugins/BlueMap/webserver.conf")).toContain("port: 8101");
});

test("a value java.util.Properties would read back differently is escaped, and the file stays stable", async () => {
	const unescaped = (stored: string): string => stored.replace(/\\(.)/g, "$1");

	for (const password of ["a:b", "k=v", "#hash", "bang!", "back\\slash", " leading", "fd7a:115c::1\\x"]) {
		const dir = freshDir();

		await setup(dir, { ...SITE, MC_RCON_PASSWORD: password });
		expect(unescaped(/^rcon\.password=(.*)$/m.exec(text(dir, "server.properties"))?.[1] ?? "")).toBe(password);
		expect(await setup(dir, { ...SITE, MC_RCON_PASSWORD: password })).toEqual([]);
	}
});

test("escaping a property value keeps it recoverable, whatever it holds", () => {
	hegel.test((tc) => {
		const value = tc.draw(gs.text({ maxSize: 30, alphabet: "ab :=#!\\" }));

		expect(propertiesEscape(value).replace(/\\(.)/g, "$1")).toBe(value);
	});
});

test("tracked config lands in the server directory unchanged", async () => {
	const dir = freshDir();

	await setup(dir, SITE);

	for (const [installed, tracked] of [
		["spigot.yml", "spigot.yml"],
		["eula.txt", "eula.txt"],
		["config/paper-global.yml", "config/paper-global.yml"],
		["plugins/spark/config.json", "plugin-config/spark/config.json"],
		["plugins/CoreProtect/config.yml", "plugin-config/CoreProtect/config.yml"],
	] as const) {
		expect(text(dir, installed)).toBe(readFileSync(join(SOURCE, tracked), "utf8"));
	}
});

test("the whitelist gets the tracked names and a named set's player, and keeps entries added later", async () => {
	const dir = freshDir();
	const addedOverRcon = { uuid: offlineUuid("tb_alpha"), name: "tb_alpha" };

	await Bun.write(join(dir, "whitelist.json"), JSON.stringify([addedOverRcon]));
	await setup(dir, { ...SITE, MC_PLAYER: "lamo_b" });

	const entries: ReadonlyArray<{ uuid: string; name: string }> = JSON.parse(text(dir, "whitelist.json"));

	expect(entries[0]).toEqual(addedOverRcon);
	expect(new Set(entries.map((entry) => entry.name))).toEqual(
		new Set([
			"tb_alpha",
			"lamo_b",
			...readFileSync(join(SOURCE, "whitelist.txt"), "utf8")
				.split(/\s+/)
				.filter((name) => name !== ""),
		]),
	);
	expect(entries).toContainEqual({ uuid: offlineUuid("lamo_b"), name: "lamo_b" });
});

test("max-players is 4 unless the set says MC_MAX_PLAYERS, and a value that is not a count is refused", async () => {
	const dir = freshDir();

	await setup(dir, SITE);
	expect(text(dir, "server.properties")).toContain("max-players=4\n");

	await setup(dir, { ...SITE, MC_MAX_PLAYERS: "12" });
	expect(text(dir, "server.properties")).toContain("max-players=12\n");

	for (const count of ["0", "x", "1000"]) expect(await failure(freshDir(), { ...SITE, MC_MAX_PLAYERS: count })).toContain("MC_MAX_PLAYERS");
});

test("an offline player's UUID is the one Java makes from its name", () => {
	expect(offlineUuid("Notch")).toBe("b50ad385-829d-3141-a216-7e7d7539ba7f");
});

test("BlueMap listens on each set's address and port, and a second run changes nothing", async () => {
	for (const [host, gamePort, mapPort] of [
		["127.0.0.1", "25565", "8100"],
		["100.64.1.2", "25566", "8101"],
		["::1", "25567", "8102"],
	] as const) {
		const dir = freshDir();
		const site = { ...SITE, MC_SERVER_HOST: host, MC_SERVER_PORT: gamePort };

		await setup(dir, site);
		expect(text(dir, "plugins/BlueMap/webserver.conf")).toContain(`ip: "${host}"`);
		expect(text(dir, "plugins/BlueMap/webserver.conf")).toContain(`port: ${mapPort}`);
		expect(() => statSync(join(dir, "plugins/BlueMap/webserver.conf.template"))).toThrow();
		expect(await setup(dir, site)).toEqual([]);

		await setup(dir, { ...site, MC_BLUEMAP_PORT: "8200" });
		expect(text(dir, "plugins/BlueMap/webserver.conf")).toContain("port: 8200");
	}
});

test("BlueMap lists a map only once its world folder exists, and drops it if the folder is gone", async () => {
	const dir = freshDir();
	const task = join(dir, "plugins/BlueMap/maps/task.conf");

	mkdirSync(join(dir, "world"), { recursive: true });
	await setup(dir, SITE);
	expect(existsSync(join(dir, "plugins/BlueMap/maps/arena.conf"))).toBe(true);
	expect(existsSync(task)).toBe(false);

	mkdirSync(join(dir, "bench_task"));
	expect(await setup(dir, SITE)).toEqual(["plugins/BlueMap/maps/task.conf"]);
	expect(text(dir, "plugins/BlueMap/maps/task.conf")).toBe(readFileSync(join(SOURCE, "plugin-config/BlueMap/maps/task.conf"), "utf8"));

	rmSync(join(dir, "bench_task"), { recursive: true });
	expect(await setup(dir, SITE)).toEqual(["plugins/BlueMap/maps/task.conf"]);
	expect(existsSync(task)).toBe(false);
	expect(await setup(dir, SITE)).toEqual([]);
});

test("in an Apple Container Paper and BlueMap listen on the container's own interfaces, and an unknown runtime is refused", async () => {
	const dir = freshDir();

	await setup(dir, { ...SITE, MC_SERVER_RUNTIME: "apple-container" });
	expect(text(dir, "server.properties")).toContain("server-ip=0.0.0.0\n");
	expect(text(dir, "plugins/BlueMap/webserver.conf")).toContain('ip: "0.0.0.0"');
	expect(await failure(freshDir(), { ...SITE, MC_SERVER_RUNTIME: "podman" })).toContain("MC_SERVER_RUNTIME");
});

test("BlueMap refuses public, LAN and wildcard listeners and ports out of range", async () => {
	for (const host of ["0.0.0.0", "::", "192.168.1.2", "8.8.8.8"]) expect(await failure(freshDir(), { ...SITE, MC_SERVER_HOST: host })).toContain("loopback or tailnet");

	for (const port of ["0", "65536", "abc"]) expect(await failure(freshDir(), { ...SITE, MC_BLUEMAP_PORT: port })).toContain("MC_BLUEMAP_PORT");
});

test("placeholders are filled from the lookup, `$$` is a dollar, and a missing name is named", () => {
	const filled = Effect.runSync(
		substitute("a=$ONE b=${TWO}x $$", (name) =>
			new Map([
				["ONE", "1"],
				["TWO", "2"],
			]).get(name),
		),
	);

	expect(filled).toBe("a=1 b=2x $");
	expect(Effect.runSync(substitute("$MISSING", () => undefined).pipe(Effect.flip)).message).toContain("MISSING");
});
