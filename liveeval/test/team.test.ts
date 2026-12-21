import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Ref, Result } from "effect";
import { Telemetry } from "../src/telemetry.ts";
import { type RunSpec, specOf, teamPlayerSpec } from "../src/run-spec.ts";
import { entryOf, playerObjective } from "../src/team.ts";
import { appendChat, bringHomes, keepHome } from "../src/team-files.ts";

const FILE = "/specs/team.json";

const team = (overrides: Partial<typeof RunSpec.Encoded> = {}) =>
	specOf(
		{
			label: "swarm",
			set: "lamo_f",
			play: { kind: "bench", task: "T13", seed: 1, template: "t13-w1" },
			agent: { ai_config: { aliases: { main: { route: "anthropic", model: "claude-sonnet-5-5", effort: "medium" } } }, bash_wait_ms: 30_000 },
			team: {
				players: [{ set: "lamo_f" }, { set: "swarm_a", agent: { bash_wait_ms: 5000 } }],
			},
			...overrides,
		},
		FILE,
	);

test("a team player's spec is the run's on its own set, with its agent settings over the run's and no team", () => {
	const spec = Result.getOrThrow(team());
	const [, miner] = spec.team?.players ?? [];

	if (miner === undefined) throw new Error("no second player");
	const own = Result.getOrThrow(teamPlayerSpec(spec, miner, FILE));

	expect(own.set).toBe("swarm_a");
	expect(own.team).toBeUndefined();
	expect(own.agent.bash_wait_ms).toBe(5000);
	expect(own.agent.ai_config).toEqual(spec.agent.ai_config);
});

test("a team player's AI config replaces the run's", () => {
	const spec = Result.getOrThrow(team());
	const opus = { aliases: { main: { route: "anthropic", model: "claude-opus-5-5", effort: "high" } } };
	const own = Result.getOrThrow(teamPlayerSpec(spec, { set: "swarm_b", agent: { ai_config: opus } }, FILE));

	expect(own.agent.ai_config.aliases["main"]?.model).toBe("claude-opus-5-5");
});

test("a team plays one template world, without a human or a kill", () => {
	expect(Result.isFailure(team({ play: { kind: "early_game", task: "table", seed: 1 } }))).toBe(true);
	expect(Result.isFailure(team({ kill_at_s: 60 }))).toBe(true);
	expect(Result.isSuccess(team({ play: { kind: "free", objective: "Build a house.", template: "t13-w1" }, agent: {} }))).toBe(true);
});

test("each player is told the others' names and its own personality, not a role and not the others' personalities", () => {
	const roster = [{ name: "lamo_f", personality: "terse" }, { name: "swarm_a", personality: "careful" }, { name: "swarm_b" }];
	const told = playerObjective("Make an iron sword.", roster, "swarm_a", false);

	expect(told).toContain("Make an iron sword.");
	expect(told).toContain("careful");
	expect(told).toContain("The others: lamo_f, swarm_b.");
	expect(told).not.toContain("terse");
	expect(told).not.toContain("role");
});

test("a player is told to talk in chat and keep its work in /team, and its own folder, kept for its next run with a team home", () => {
	const roster = [{ name: "Juniper" }, { name: "Rowan" }];

	expect(playerObjective("Collect logs.", roster, "Juniper", false)).toContain("Talk to your teammates in the game's chat");
	expect(playerObjective("Collect logs.", roster, "Juniper", false)).toContain("/team/home/Juniper is your own folder.");
	expect(playerObjective("Collect logs.", roster, "Juniper", true)).toContain("/team/home/Juniper is your own folder, kept under your name for your next run.");
});

test("a player named in the spec must be the name its set's client plays as", () => {
	expect(Effect.runSync(entryOf("Juniper", { set: "lamo_e4", name: "Juniper", personality: "calm" }))).toEqual({ name: "Juniper", personality: "calm" });
	expect(Effect.runSync(entryOf("lamo_e4", { set: "lamo_e4" }))).toEqual({ name: "lamo_e4" });
	expect(Effect.runSync(Effect.flip(entryOf("lamo_e4", { set: "lamo_e4", name: "Juniper" }))).message).toContain("tools/clients.sh rename lamo_e4 Juniper");
});

test("a player's own folder comes from the team home, open to the containers' user, and goes back in place of what the home had", async () => {
	const root = mkdtempSync(join(tmpdir(), "team-home-"));
	const home = join(root, "home");
	const shared = join(root, "shared");

	mkdirSync(join(home, "Juniper", "maps"), { recursive: true });
	writeFileSync(join(home, "Juniper", "notes.md"), "trees north");
	writeFileSync(join(home, "Juniper", "maps", "old.txt"), "old");
	const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) => Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

	await run(bringHomes(home, shared, ["Juniper", "Rowan"]));
	expect(readFileSync(join(shared, "home", "Juniper", "notes.md"), "utf8")).toBe("trees north");
	expect(statSync(join(shared, "home", "Juniper", "notes.md")).mode & 0o777).toBe(0o666);
	expect(statSync(join(shared, "home", "Rowan")).mode & 0o777).toBe(0o777);

	writeFileSync(join(shared, "home", "Juniper", "notes.md"), "trees north, iron east");
	rmSync(join(shared, "home", "Juniper", "maps"), { recursive: true });
	await run(keepHome(home, shared, "Juniper"));
	await run(keepHome(home, shared, "Rowan"));
	expect(readFileSync(join(home, "Juniper", "notes.md"), "utf8")).toBe("trees north, iron east");
	expect(existsSync(join(home, "Juniper", "maps"))).toBe(false);
	expect(existsSync(join(home, "Rowan"))).toBe(true);
	rmSync(root, { recursive: true });
});

test("a player's folder that cannot be copied whole leaves the team home as it was", async () => {
	const root = mkdtempSync(join(tmpdir(), "team-home-"));
	const home = join(root, "home");
	const shared = join(root, "shared");
	const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) => Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

	mkdirSync(join(home, "Juniper"), { recursive: true });
	writeFileSync(join(home, "Juniper", "notes.md"), "trees north");
	await run(bringHomes(home, shared, ["Juniper"]));
	writeFileSync(join(shared, "home", "Juniper", "notes.md"), "trees north, iron east");
	writeFileSync(join(shared, "home", "Juniper", "key"), "the container's own", { mode: 0o000 });

	expect((await run(Effect.flip(keepHome(home, shared, "Juniper"))))._tag).toBe("HomeNotCopied");
	expect(readFileSync(join(home, "Juniper", "notes.md"), "utf8")).toBe("trees north");

	rmSync(join(shared, "home", "Juniper", "key"));
	await run(keepHome(home, shared, "Juniper"));
	expect(readdirSync(home)).toEqual(["Juniper"]);
	expect(readFileSync(join(home, "Juniper", "notes.md"), "utf8")).toBe("trees north, iron east");
	rmSync(root, { recursive: true });
});

test("a player's folder keeps only folders and regular files: a FIFO or symlink the container left there is skipped, and a folder that is a symlink copies nothing", async () => {
	const root = mkdtempSync(join(tmpdir(), "team-home-"));
	const home = join(root, "home");
	const shared = join(root, "shared");
	const outside = join(root, "outside");
	const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) => Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

	mkdirSync(outside);
	writeFileSync(join(outside, "secret"), "host only");
	await run(bringHomes(undefined, shared, ["Juniper", "Rowan"]));
	const juniper = join(shared, "home", "Juniper");

	mkdirSync(join(juniper, "maps"));
	writeFileSync(join(juniper, "maps", "north.txt"), "trees");
	expect(Bun.spawnSync(["mkfifo", join(juniper, "maps", "pipe")]).exitCode).toBe(0);
	symlinkSync(join(outside, "secret"), join(juniper, "secret"));
	symlinkSync(outside, join(juniper, "outside"));
	rmSync(join(shared, "home", "Rowan"), { recursive: true });
	symlinkSync(outside, join(shared, "home", "Rowan"));

	await run(keepHome(home, shared, "Juniper"));
	await run(keepHome(home, shared, "Rowan"));
	expect(readdirSync(join(home, "Juniper"), { recursive: true }).sort()).toEqual(["maps", "maps/north.txt"]);
	expect(readdirSync(join(home, "Rowan"))).toEqual([]);
	expect(lstatSync(join(home, "Rowan")).isDirectory()).toBe(true);

	rmSync(shared, { recursive: true });
	await run(bringHomes(home, shared, ["Juniper"]));
	expect(readFileSync(join(shared, "home", "Juniper", "maps", "north.txt"), "utf8")).toBe("trees");
	rmSync(root, { recursive: true });
});

test("the team's chat log gets each player's new chat line once, in order, without commands or the server's own lines", async () => {
	const root = mkdtempSync(join(tmpdir(), "team-chat-"));
	const log = join(root, "chat.jsonl");
	const event = (ms: number, player: string | null, message: string) => JSON.stringify({ tick: 1, ms, player, type: "chat", message });
	let events = [event(1_795_000_000_000, "Juniper", "trees north"), JSON.stringify({ tick: 2, ms: 1, player: "Rowan", type: "tick" }), event(1_795_000_001_000, null, "server line")].join("\n");
	const telemetry = Layer.succeed(Telemetry, Telemetry.of({ events: () => Effect.succeed(events) }));
	const heard = Effect.runSync(Ref.make(0));
	const append = () => Effect.runPromise(appendChat("run", log, heard).pipe(Effect.provide(telemetry)));

	writeFileSync(log, "");
	await append();
	events = [events, event(1_795_000_002_000, "Rowan", "/msg Juniper hi"), event(1_795_000_003_000, "Rowan", "on my way")].join("\n");
	await append();
	await append();

	expect(
		readFileSync(log, "utf8")
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line)),
	).toEqual([
		{ time: "2026-11-18T11:06:40.000Z", from: "Juniper", text: "trees north" },
		{ time: "2026-11-18T11:06:43.000Z", from: "Rowan", text: "on my way" },
	]);
	rmSync(root, { recursive: true });
});
