import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Result, Schema } from "effect";
import { DEFAULT_WIKI_DIRECTORY } from "../../sandbox/src/knowledge.ts";
import { conditionsDigest, encodeSpec, gridReachOf, loadSpec, resolveSpec, RunSpec, specOf } from "../src/run-spec.ts";
import { agentSettings } from "../src/run-files.ts";
import { comparison, digest, RunRecord } from "../src/run-record.ts";
import { agentManifest, description, runRecord } from "./fixtures.ts";

type Encoded = typeof RunSpec.Encoded;

const decode = Schema.decodeUnknownSync(RunSpec);

const drawSpec = (tc: hegel.TestCase): Encoded => {
	const maybe = <A>(value: A): A | undefined => (tc.draw(gs.booleans()) ? value : undefined);
	const seed = tc.draw(gs.integers({ minValue: -1000, maxValue: 1000 }));

	const play = tc.draw(
		gs.sampledFrom<Encoded["play"]>([
			{ kind: "early_game", task: "table", seed },
			{ kind: "early_game", task: "pickaxe", seed },
			{ kind: "reach", seed, stall_s: 30 },
			{ kind: "bench", task: "T13", seed, template: "T13-heldout" },
			{ kind: "bench", task: "T13", seed, respawn_protection_s: 60 },
			{
				kind: "free",
				objective: "Beat Minecraft.",
				template: "dragon",
				advancement: "minecraft:end/kill_dragon",
				rules: { difficulty: "easy", time: seed, daylight_cycle: true, mobs: true, kit: [], one_life: false },
			},
		]),
	);

	const agent = {
		model: maybe(tc.draw(gs.sampledFrom(["main", "opus"]))),
		reads: maybe(tc.draw(gs.arrays(gs.sampledFrom(["entities", "crosshair", "heightGrid", "visibleSurfaces", "itemNames", "screenCues", "subtitles"] as const), { maxSize: 7 }))),
		disabled_tools: maybe(tc.draw(gs.arrays(gs.sampledFrom(["bash", "read", "write", "edit"] as const), { maxSize: 2 }))),
		max_pause_minutes: maybe(tc.draw(gs.integers({ minValue: 0, maxValue: 60 }))),
		bash_wait_ms: maybe(tc.draw(gs.integers({ minValue: 1, maxValue: 60_000 }))),
		ai_config: maybe({ aliases: { main: { route: tc.draw(gs.sampledFrom(["anthropic", "openai"] as const)), model: "m" } } }),
		compaction: maybe({ background_start_tokens: tc.draw(gs.integers({ minValue: 1, maxValue: 900_000 })) }),
	};

	const spec = {
		label: maybe("probe"),
		set: maybe(tc.draw(gs.sampledFrom(["lamo", "lamo_b"]))),
		play,
		seconds: maybe(tc.draw(gs.integers({ minValue: 1, maxValue: 10_800 }))),
		agent: maybe(Object.fromEntries(Object.entries(agent).filter(([, value]) => value !== undefined))),
		kill_at_s: maybe(tc.draw(gs.integers({ minValue: 0, maxValue: 600 }))),
		reminder_every_s: maybe(600),
		retry_rate_limited: maybe(tc.draw(gs.integers({ minValue: 0, maxValue: 3 }))),
	};

	return Schema.decodeUnknownSync(Schema.toEncoded(RunSpec))(Object.fromEntries(Object.entries(spec).filter(([, value]) => value !== undefined)));
};

test("a spec read back from what it encodes to is the same spec, its defaults written out", () => {
	hegel.test((tc) => {
		const spec = decode(drawSpec(tc));
		const written = encodeSpec(spec);

		expect(decode(written)).toEqual(spec);
		expect(encodeSpec(decode(written))).toEqual(written);
	});
});

const BASE = decode({
	set: "lamo_b",
	play: { kind: "early_game", task: "table", seed: 3 },
	seconds: 120,
	agent: { ai_config: { aliases: { main: { route: "anthropic", model: "claude-haiku-5-5" } } } },
});

/** One change to each field that changes what a run does. */
const CHANGES: ReadonlyArray<readonly [string, Encoded]> = [
	["set", { ...encodeSpec(BASE), set: "lamo" }],
	["human", { ...encodeSpec(BASE), human: "human_a" }],
	["kill_at_s", { ...encodeSpec(BASE), kill_at_s: 60 }],
	["reminder_every_s", { ...encodeSpec(BASE), reminder_every_s: 60 }],
	["server.tick_rate", { ...encodeSpec(BASE), server: { tick_rate: 40 } }],
	...(
		[
			["ai_config", { ai_config: { aliases: { main: { route: "anthropic", model: "claude-haiku-5-5", effort: "high" } } } }],
			[
				"ai_config prices",
				{ ai_config: { aliases: { main: { route: "anthropic", model: "claude-haiku-5-5" } }, prices: { "claude-haiku-5-5": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } },
			],
			["model", { model: "haiku" }],
			["reads", { reads: ["entities"] }],
			["reads none", { reads: [] }],
			["disabled_tools", { disabled_tools: ["edit"] }],
			["max_pause_minutes", { max_pause_minutes: 0 }],
			["bash_wait_ms", { bash_wait_ms: 2000 }],
			["seed_knowledge", { seed_knowledge: "/runs/earlier/records/workspace" }],
			["wiki", { wiki: true }],
			["library", { library: { repo: "/library" } }],
			["library refine", { library: { repo: "/library", refine: true } }],
			["compaction", { compaction: { reserve_tokens: 1000 } }],
			["porcelain", { porcelain: false }],
			["frames", { frames: false }],
		] as const
	).map(([name, change]): readonly [string, Encoded] => [`agent.${name}`, { ...encodeSpec(BASE), agent: { ...encodeSpec(BASE).agent, ...change } }]),
];

test("the conditions digest changes with each field that changes the run, and not with the label, the play, the time cap or the retries", () => {
	const base = conditionsDigest(BASE);
	const { label: _label, play: _play, seconds: _seconds, retry_rate_limited: _retries, server: _server, ...beforeTickRate } = encodeSpec(BASE);

	expect(base).toBe(digest(beforeTickRate));

	for (const [name, changed] of CHANGES) expect([name, conditionsDigest(decode(changed))]).not.toEqual([name, base]);
	expect(conditionsDigest(decode({ ...encodeSpec(BASE), label: "another" }))).toBe(base);
	expect(conditionsDigest(decode({ ...encodeSpec(BASE), play: { kind: "early_game", task: "table", seed: 4 }, seconds: 600, retry_rate_limited: 2 }))).toBe(base);
});

test("the conditions digest is one digest wherever the spec and its files lie, alone or in a team, and still says whether the run has a seed, a wiki and a library (#336)", () => {
	hegel.test((tc) => {
		const maybe = <A>(value: A): A | undefined => (tc.draw(gs.booleans()) ? value : undefined);
		const places = { seed_knowledge: maybe("knowledge"), wiki: maybe("../wiki"), library: maybe({ repo: "../library", ref: "abc" }) };
		const named = Object.fromEntries(Object.entries(places).filter(([, value]) => value !== undefined));
		const drawn = drawSpec(tc);
		const spec = decode({ ...drawn, agent: { ...drawn.agent, ...named } });
		const digestIn = (dir: string): string => conditionsDigest(Result.getOrThrow(resolveSpec(spec, join(dir, "spec.json"))));

		expect(digestIn("/home/one/checkout/specs")).toBe(digestIn("/srv/two"));

		if (Object.keys(named).length > 0) expect(digestIn("/srv/two")).not.toBe(conditionsDigest(Result.getOrThrow(resolveSpec(decode(drawn), "/srv/two/spec.json"))));
	});

	const teamIn = (dir: string): string =>
		conditionsDigest(
			decode({ play: { kind: "bench", task: "T13", seed: 1 }, team: { players: [{ set: "lamo_e", agent: { seed_knowledge: `${dir}/knowledge`, ai_config_file: `${dir}/ai.json` } }] } }),
		);

	expect(teamIn("/home/one")).toBe(teamIn("/srv/two"));
});

test("a spec that leaves reads out has the entities, crosshair, height grid and visible surfaces reads on, one that says none has none, and item names, screen cues and subtitles only when named, each a different condition", () => {
	const plain = decode({ play: { kind: "free", objective: "Make a crafting table." } });
	const none = decode({ play: { kind: "free", objective: "Make a crafting table." }, agent: { reads: [] } });
	const surfaces = decode({ play: { kind: "free", objective: "Make a crafting table." }, agent: { reads: ["entities", "crosshair", "heightGrid"] } });
	const items = decode({ play: { kind: "free", objective: "Make a crafting table." }, agent: { reads: ["entities", "crosshair", "heightGrid", "itemNames"] } });
	const cues = decode({ play: { kind: "free", objective: "Make a crafting table." }, agent: { reads: ["entities", "crosshair", "heightGrid", "screenCues"] } });

	const subtitles = decode({ play: { kind: "free", objective: "Make a crafting table." }, agent: { reads: ["entities", "crosshair", "heightGrid", "subtitles"] } });

	expect(plain.agent.reads).toEqual(["entities", "crosshair", "heightGrid", "visibleSurfaces"]);
	expect(none.agent.reads).toEqual([]);
	expect(conditionsDigest(plain)).not.toBe(conditionsDigest(none));
	expect(conditionsDigest(plain)).not.toBe(conditionsDigest(surfaces));
	expect(conditionsDigest(plain)).not.toBe(conditionsDigest(items));
	expect(conditionsDigest(plain)).not.toBe(conditionsDigest(cues));
	expect(conditionsDigest(surfaces)).not.toBe(conditionsDigest(cues));
	expect(conditionsDigest(subtitles)).not.toBe(conditionsDigest(surfaces));
	expect(conditionsDigest(plain)).not.toBe(conditionsDigest(subtitles));
});

test("a spec's height grid reach is a condition of its own, left out the same condition as before, and refused without the heightGrid read", () => {
	const play = { kind: "free", objective: "Make a crafting table." } as const;
	const plain = specOf({ play, agent: {} }, "plain.json");
	const wide = specOf({ play, agent: { height_grid: { ahead: 10, own_column: true } } }, "wide.json");

	if (!Result.isSuccess(plain) || !Result.isSuccess(wide)) throw new Error("specs refused");
	expect(gridReachOf(plain.success.agent.height_grid)).toEqual({ ahead: 5, ownColumn: false });
	expect(gridReachOf(wide.success.agent.height_grid)).toEqual({ ahead: 10, ownColumn: true });
	expect(encodeSpec(plain.success).agent).not.toHaveProperty("height_grid");
	expect(conditionsDigest(plain.success)).not.toBe(conditionsDigest(wide.success));
	expect(Result.isFailure(specOf({ play, agent: { reads: ["entities"], height_grid: { own_column: true } } }, "off.json"))).toBe(true);
	expect(() => decode({ play, agent: { height_grid: { ahead: 11 } } })).toThrow();
});

test("an AI config is decoded with the sandbox's AiConfig when the spec is read, from the spec or a file beside it, and two at once are refused", () => {
	const dir = mkdtempSync(join(tmpdir(), "run-spec-"));

	const write = (name: string, value: Schema.Json): string => {
		writeFileSync(join(dir, name), JSON.stringify(value));

		return join(dir, name);
	};

	const play = { kind: "early_game", task: "table", seed: 1 };
	const good = write("ai.json", { aliases: { main: { route: "openai", model: "gpt-6.1-terra" } } });
	const bad = write("bad-ai.json", { aliases: { main: { route: "nowhere", model: "m" } } });

	const named = loadSpec(write("named.json", { play, agent: { ai_config_file: "ai.json" } }));

	expect(Result.isSuccess(named) && named.success.agent.ai_config).toEqual({ aliases: { main: { route: "openai", model: "gpt-6.1-terra" } } });
	expect(Result.isFailure(loadSpec(write("bad-named.json", { play, agent: { ai_config_file: "bad-ai.json" } })))).toBe(true);
	expect(Result.isFailure(loadSpec(write("bad-inline.json", { play, agent: { ai_config: { aliases: { main: { route: "anthropic" } } } } })))).toBe(true);
	expect(Result.isFailure(loadSpec(write("plain.json", { play }), bad))).toBe(true);
	expect(Result.isFailure(loadSpec(join(dir, "named.json"), good))).toBe(true);

	const defaults = loadSpec(join(dir, "plain.json"));

	expect(Result.isSuccess(defaults) && defaults.success.agent.ai_config.aliases["main"]?.model).toBe("claude-opus-5-5");
});

test("a spec's summary alias must be an llm alias of its AI config, and the stock prompt refuses one", () => {
	const ai_config = { aliases: { main: { route: "openai", model: "gpt-6-luna" }, opus: { route: "anthropic", model: "claude-opus-5-5" }, decision: { route: "typesafeai", model: "d" } } } as const;
	const play = { kind: "early_game", task: "table", seed: 1 } as const;
	const loads = (compaction: { summary_alias: string; prompt?: "stock" | "game" }): boolean => Result.isSuccess(specOf({ play, agent: { ai_config, compaction } }, "spec.json"));

	expect(loads({ summary_alias: "opus" })).toBe(true);
	expect(loads({ summary_alias: "opus", prompt: "game" })).toBe(true);
	expect(loads({ summary_alias: "opus", prompt: "stock" })).toBe(false);
	expect(loads({ summary_alias: "decision" })).toBe(false);
	expect(loads({ summary_alias: "sonnet" })).toBe(false);
});

test("a spec's frame format is png or jpeg with a quality from 1 to 100, a quality refuses png, and another format is another condition", () => {
	const play = { kind: "early_game", task: "table", seed: 1 } as const;
	const loads = (agent: Record<string, string | number>): boolean => Result.isSuccess(Result.flatMap(Schema.decodeUnknownResult(RunSpec)({ play, agent }), (spec) => resolveSpec(spec, "spec.json")));

	expect(loads({ frame_format: "jpeg", frame_quality: 70 })).toBe(true);
	expect(loads({ frame_format: "png" })).toBe(true);
	expect(loads({ frame_quality: 100 })).toBe(true);
	expect(loads({ frame_format: "gif" })).toBe(false);
	expect(loads({ frame_format: "jpeg", frame_quality: 0 })).toBe(false);
	expect(loads({ frame_format: "jpeg", frame_quality: 101 })).toBe(false);
	expect(loads({ frame_format: "jpeg", frame_quality: 80.5 })).toBe(false);
	expect(loads({ frame_format: "png", frame_quality: 70 })).toBe(false);

	const decoded = Schema.decodeUnknownSync(RunSpec);

	expect(conditionsDigest(decoded({ play }))).not.toBe(conditionsDigest(decoded({ play, agent: { frame_format: "jpeg" } })));
});

test("a record from before run specs still reads, and its description compares as it did", () => {
	const old = Schema.decodeUnknownSync(RunRecord)(runRecord({ runId: "20261020-120000-early_game-3-pickaxe-programming", description: description() }));

	expect(old.spec).toBeUndefined();
	expect(comparison(description())).toBe(comparison(old.description));
	expect(comparison({ ...description(), spec_digest: conditionsDigest(BASE) })).not.toBe(comparison(description()));
});

test("a spec's compaction thresholds, as the manifest records them, join the description's agent settings and set runs apart", () => {
	const compaction = { background_start_tokens: 20_000 };

	expect(agentSettings({ ...agentManifest, compaction }, []).compaction).toEqual(compaction);
	expect(agentSettings({ ...agentManifest, compaction: null }, []).compaction).toBeUndefined();
	expect(comparison(description({ agent: { compaction } }))).not.toBe(comparison(description()));
	expect(comparison(description({ agent: { compaction } }))).not.toBeNull();
});

test("a spec's respawn protection is whole seconds up to 60, and 0 only for a bench play", () => {
	const bench = (seconds?: number) => {
		const play = { kind: "bench" as const, task: "T13", seed: 1 };

		return { play: seconds === undefined ? play : { ...play, respawn_protection_s: seconds } };
	};

	expect(Result.isSuccess(specOf(bench(60), "a.json"))).toBe(true);
	expect([-1, 61, 1.5].map((each) => Result.isFailure(specOf(bench(each), "a.json")))).toEqual([true, true, true]);
	expect(Result.isFailure(specOf({ play: { kind: "free", objective: "Make an iron sword.", respawn_protection_s: 0 } }, "a.json"))).toBe(true);
});

test("a bench run is protected for 60 s after each respawn unless its spec says otherwise, and free play only when its spec says so", () => {
	const played = (play: Encoded["play"]) => Result.getOrThrow(specOf({ play }, "a.json")).play;
	const bench = { kind: "bench" as const, task: "T14", seed: 1 };
	const free = { kind: "free" as const, objective: "Make an iron sword." };

	expect(played(bench)).toEqual({ ...bench, respawn_protection_s: 60 });
	expect(played({ ...bench, respawn_protection_s: 20 })).toEqual({ ...bench, respawn_protection_s: 20 });
	expect(played({ ...bench, respawn_protection_s: 0 })).toEqual({ ...bench, respawn_protection_s: 0 });
	expect(played(free)).toEqual(free);
});

test("a spec's agent.coordinates (off by default) adds the coordinates read, once, and sets runs apart", () => {
	const play = { kind: "bench" as const, task: "T13", seed: 1 };
	const loaded = (agent: Encoded["agent"]) => Result.getOrThrow(specOf({ play, agent }, "a.json")).agent;

	expect(loaded({}).reads).not.toContain("coordinates");
	expect(loaded({ coordinates: true }).reads).toEqual(["entities", "crosshair", "heightGrid", "visibleSurfaces", "coordinates", "around"]);
	expect(loaded({ coordinates: true, reads: ["entities", "coordinates"] }).reads).toEqual(["entities", "coordinates", "around"]);
	expect(conditionsDigest(decode({ play, agent: { coordinates: true } }))).not.toBe(conditionsDigest(decode({ play })));
});

test("a spec's agent.sight is around by default and adds the around read once, screen leaves it off, and each sets runs apart", () => {
	const play = { kind: "bench" as const, task: "T13", seed: 1 };
	const loaded = (agent: Encoded["agent"]) => Result.getOrThrow(specOf({ play, agent }, "a.json")).agent;

	expect(loaded({}).sight).toBe("around");
	expect(loaded({}).reads).toEqual(["entities", "crosshair", "heightGrid", "visibleSurfaces", "around"]);
	expect(loaded({ sight: "screen" }).reads).toEqual(["entities", "crosshair", "heightGrid", "visibleSurfaces"]);
	expect(loaded({ reads: ["entities", "around"] }).reads).toEqual(["entities", "around"]);
	expect(loaded({ reads: ["entities"] }).reads).toEqual(["entities", "around"]);
	expect(loaded({ sight: "screen", reads: ["entities"] }).reads).toEqual(["entities"]);
	// SAFETY: a spec file is untyped JSON; "everywhere" is not a sight the type allows, which is what the check is for.
	expect(Result.isFailure(specOf({ play, agent: { sight: "everywhere" } } as never, "a.json"))).toBe(true);
	expect(conditionsDigest(decode({ play, agent: { sight: "screen" } }))).not.toBe(conditionsDigest(decode({ play })));
});

test("the example specs load, and smoke-screen is the screen-sight, three-read condition smoke used to be", () => {
	const load = (name: string) => Result.getOrThrow(loadSpec(fileURLToPath(new URL(`../specs/${name}.json`, import.meta.url)))).agent;

	for (const name of ["t13-terra-medium", "dragon", "swarm-t13"]) load(name);
	expect(load("smoke").sight).toBe("around");
	expect(load("smoke-screen").sight).toBe("screen");
	expect(load("smoke-screen").reads).toEqual(["entities", "crosshair", "heightGrid"]);
});

test("a spec's agent.wiki (off by default) is the default wiki directory for true, a path relative to the spec otherwise, and sets runs apart", () => {
	const play = { kind: "bench" as const, task: "T13", seed: 1 };
	const loaded = (agent: Encoded["agent"]) => Result.getOrThrow(specOf({ play, agent }, "/specs/a.json")).agent;

	expect(loaded({}).wiki).toBeUndefined();
	expect(loaded({ wiki: false }).wiki).toBeUndefined();
	expect(loaded({ wiki: true }).wiki).toBe(DEFAULT_WIKI_DIRECTORY);
	expect(loaded({ wiki: "../wikis/mine" }).wiki).toBe("/wikis/mine");
	const digestOf = (agent: Encoded["agent"]) => conditionsDigest(Result.getOrThrow(specOf({ play, agent }, "/specs/a.json")));

	expect(digestOf({ wiki: false })).toBe(digestOf({}));
	expect(digestOf({ wiki: true })).not.toBe(digestOf({}));
});

test("a free play spec carries milestones for nudges, and a bench play does not", () => {
	const milestones = [
		{ title: "Stone Age", needs: "mine stone with a pickaxe" },
		{ title: "an iron sword", needs: "craft it", item: "iron_sword" },
	];

	expect(decode({ play: { kind: "free", objective: "Make an iron sword.", milestones } }).play).toEqual({ kind: "free", objective: "Make an iron sword.", milestones });
	expect(() => decode({ play: { kind: "free", objective: "Make an iron sword.", milestones: [{ title: "Stone Age" }] } })).toThrow();
});
