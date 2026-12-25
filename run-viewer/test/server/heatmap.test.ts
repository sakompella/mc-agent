import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRecord } from "../../../liveeval/test/fixtures.ts";
import { heatmap, parseFilters } from "../../src/server/tracks.ts";

let root = "";

const ARENA = [872, 52, 82, 928, 92, 148];

const result = (id: string, task: string) => ({
	task,
	objective: "o",
	scenario: task === "table" ? "early_game-0" : `bench/${task}`,
	family: "f",
	seed: 0,
	scene_digest: "d",
	set: "lamo_b",
	label: "check",
	player: "lamo_b",
	run_id: id,
	run_dir: id,
	seconds: 60,
	run_s: 60,
	paused_s: 0,
	unresumed_wait: false,
	end: "time",
	done: false,
	time_to_done_s: null,
	milestones: {},
	deaths: 0,
	server: { status: "ok", clock_offset_s: 0 },
	status: "ok",
	mode: "human",
});

const inArena = (id: string) => ({ ...result(id, "table"), region: ARENA });

/** A trial description as the evaluator writes it, with the restoration given as JSON text so a 64-bit seed stays exact. */
const description = (restoration: string): string =>
	`{"task": {"id": "t", "name": "t", "scenario": "s", "family": "bench", "seed": 0, "scene_digest": "d", "objective": "o", "cap_s": 60.0, "version": "v"}, "description": {"set": "lamo_b", "server": {"paper": null, "telemetry_plugin": null, "telemetry_plugin_sha256": null}, "client": {"machine": null, "minecraft": null, "mod": null, "mod_sha256": null, "renderer": null, "frame": null, "fov": null}, "agent": null, "verifier": "v", "restoration": ${restoration}, "agent_manifest": null}}`;

const template = (name: string, seed: string): string => description(`{"method": "world-template", "template": {"name": "${name}", "seed": ${seed}, "sha256": "s"}, "world_settings": []}`);

const telemetry = (x: number, z: number): string =>
	[{ tick: 0, ms: 0, player: null, type: "run_start", sample_every_ticks: 1 }, ...[0, 1, 2].map((step) => ({ tick: step, ms: step * 50, player: "lamo_b", type: "tick", x: x + step, y: 64, z }))]
		.map((event) => JSON.stringify(event))
		.join("\n");

const write = async (id: string, files: Readonly<Record<string, string>>) => {
	await mkdir(join(root, id), { recursive: true });
	await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(root, id, name), text)));
};

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "heatmap-worlds-"));
	await write("20261023-100000-arena-before-descriptions", { "result.json": JSON.stringify(inArena("a")), "server.jsonl": telemetry(900, 110) });
	await write("20261025-100000-arena", {
		"result.json": JSON.stringify(inArena("b")),
		"description.json": description(`{"method": "region-clone", "region": [${ARENA.join(", ")}], "world_settings": []}`),
		"server.jsonl": telemetry(905, 115),
	});
	await write("20261025-110000-bench-T9a", { "result.json": JSON.stringify(result("c", "T9a")), "description.json": template("T9a", "-1756751152973089394"), "server.jsonl": telemetry(0, 3) });
	await write("20261026-100000-bench-T3", { "result.json": JSON.stringify(result("d", "T3")), "description.json": template("T3", "7"), "server.jsonl": telemetry(-4, 8) });
	await write("20261026-110000-bench-T9a", { "result.json": JSON.stringify(result("e", "T9a")), "description.json": template("T9a", "-1756751152973089394"), "server.jsonl": telemetry(1, 2) });
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

const ask = (query: string) => heatmap(root, parseFilters(new URLSearchParams(query)), () => false);

test("runs are grouped by the world they played in, a template's 64-bit seed kept exact", () => {
	expect(ask("").worlds.map((world) => [world.key, world.runs])).toEqual([
		["arena", 2],
		["template/T9a/-1756751152973089394", 2],
		["template/T3/7", 1],
	]);
});

test("without a world the heatmap shows the newest run's, and only that world's runs and facets", () => {
	const shown = ask("");

	expect(shown.world).toBe("template/T9a/-1756751152973089394");
	expect(shown.runs.map((run) => run.id)).toEqual(["20261025-110000-bench-T9a", "20261026-110000-bench-T9a"]);
	expect(shown.options.task).toEqual(["T9a"]);
});

test("a named world shows its runs, the filters narrow them, and the default world follows the filters", () => {
	expect(ask("world=arena").runs.map((run) => run.id)).toEqual(["20261023-100000-arena-before-descriptions", "20261025-100000-arena"]);
	expect(ask("world=arena&since=2026-10-24").runs.map((run) => run.id)).toEqual(["20261025-100000-arena"]);
	expect(ask("task=T3").world).toBe("template/T3/7");
});

/** The columns each run's player stood in, for the runs of a directory of their own. */
const shownIn = async (runs: Readonly<Record<string, Readonly<Record<string, string>>>>) => {
	const own = await mkdtemp(join(tmpdir(), "heatmap-runs-"));

	try {
		for (const [id, files] of Object.entries(runs)) {
			await mkdir(join(own, id));
			await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(own, id, name), text)));
		}

		return heatmap(own, parseFilters(new URLSearchParams("world=arena")), () => false).runs.map((run) => [run.id, run.cells.length]);
	} finally {
		await rm(own, { recursive: true, force: true });
	}
};

test("a team's player, whose record has no flat row, is shown by its own track in the team's telemetry", async () => {
	const player = runRecord({
		runId: "20261121-134549-team-lamo_b",
		sections: { trial: { player: "lamo_b" }, verifier: { bench: { team_run: "20261121-134549-team" } }, recordings: { server: { status: "ok", clock_offset_s: 0 } } },
	});

	expect(
		await shownIn({
			"20261121-134549-team": { "team.json": "{}", "server.jsonl": telemetry(900, 110) },
			"20261121-134549-team-lamo_b": { "run.json": JSON.stringify(player), "description.json": description(`{"method": "region-clone", "region": [${ARENA.join(", ")}], "world_settings": []}`) },
		}),
	).toEqual([["20261121-134549-team-lamo_b", 3]]);
});

test("a run whose telemetry has none of its player's positions is left out", async () => {
	expect(await shownIn({ "20261121-100000-other": { "result.json": JSON.stringify({ ...inArena("x"), player: "lamo_c" }), "server.jsonl": telemetry(900, 110) } })).toEqual([]);
});

test("telemetry that lost events still shows what it kept, and a file without its first line leaves out only its own run", async () => {
	const run = (server: Readonly<Record<string, string | number>>) => JSON.stringify({ ...inArena("x"), server });

	expect(
		await shownIn({
			"20261121-100000-lossy": { "result.json": run({ status: "lossy", clock_offset_s: 0, dropped: 3 }), "server.jsonl": telemetry(900, 110) },
			"20261121-110000-cut": { "result.json": run({ status: "ok", clock_offset_s: 0 }), "server.jsonl": telemetry(900, 110).split("\n").slice(1).join("\n") },
			"20261121-120000-unavailable": { "result.json": run({ status: "unavailable: no plugin" }) },
		}),
	).toEqual([["20261121-100000-lossy", 3]]);
});
