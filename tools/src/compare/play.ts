import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { benchScoring, type Chat, type ChatLine, clear, prepare, type VerifierSpec, verifierId } from "@lamo/liveeval/bench-scoring";
import { Draw, drawTask, placed, rulesCommands, taskNamed, TASKS } from "@lamo/liveeval/bench-tasks";
import { milestones, VERIFIER } from "@lamo/liveeval/early-game";
import { reach, reachTask, verifierOf } from "@lamo/liveeval/reach";
import { type RunRecord, taskVersion } from "@lamo/liveeval/run-record";
import { RECORD_FILE, readRecord } from "@lamo/liveeval/run-records";
import { commands, digest, FAMILIES, groundY, isTargetless, pathLength, problems, Scene, target } from "@lamo/liveeval/scene";
import type { Scoring } from "@lamo/liveeval/scoring";
import { MILESTONES, TASKS as EARLY_GAME_TASKS } from "@lamo/liveeval/tasks";
import { serverEvents } from "@lamo/liveeval/telemetry";
import { Effect, FileSystem, Option, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { type ScriptedRcon, scriptedRcon } from "../testing/scripted-rcon.ts";
import { type Difference, diff, isFields, type Json } from "./diff.ts";
import { conclude, type Findings, knownFile, roots } from "./report.ts";

const REPO = new URL("../../../", import.meta.url).pathname;

/** The tag whose Python drew every run so far (`liveeval/DRAW_RANDOM.md`). */
export const PYTHON_DRAWS = "python-draws";

/**
 * The Python of `sys.argv[1]` (a checkout), reading set settings from `sys.argv[2]`, answering the request on stdin as JSON: the bench
 * tasks, verifier ids, draws, setup commands, scenes, and verifiers replayed over the polls the TypeScript side made. A failed draw,
 * setup or scene is `{"error": its class, "message": ...}`; a failed replay keeps the polls before it and adds `"error": {"name", "message"}`.
 */
const PYTHON = String.raw`
import json, sys
from dataclasses import asdict
from pathlib import Path
checkout, settings = sys.argv[1:]
sys.path[:0] = [checkout, str(Path(checkout) / "tools")]
import site_env
site_env.ROOT = Path(settings)
site_env.SITE_ENV, site_env.SETS_DIR = site_env.ROOT / "run" / "site.env", site_env.ROOT / "run" / "sets"
from liveeval import bench, bench_tasks, early_game, python_draws, reach, worlds
from liveeval.scene import Scene, problems
from liveeval.tasks import TASKS

request = json.load(sys.stdin)

def guarded(work):
    try:
        return work()
    except Exception as error:
        return {"error": type(error).__name__, "message": str(error)}

class Answers:
    """Answers each command from the table the TypeScript side was given, and keeps what was sent."""
    def __init__(self, table=None):
        self.table, self.sent = table, []
    def command(self, text):
        self.sent.append(text)
        if text.startswith("execute in minecraft:bench_task run forceload add"):
            return "Marked 1 chunk(s)"
        if text.startswith("execute in minecraft:bench_task if loaded"):
            return "Test passed"
        return "" if self.table is None else self.table[text]

def task_data(task):
    return {"name": task.name, "cap_s": task.cap_s, "revision": task.revision, "rules": asdict(task.rules), "criteria": [{"kind": type(c).__name__, **asdict(c)} for c in task.criteria]}

def scene(family, seed):
    s = Scene.from_seed(family, seed)
    return {**python_draws.draw(family, seed), "problems": problems(s), "ground_y": s.ground_y, "target": None if family == "early_game" else list(s.target), "path_length": None if family == "early_game" else s.path_length()}

def setup(name, seed):
    task, rcon = bench_tasks.TASKS[name], Answers()
    bench.set_up(rcon, task, task.drawn(seed), (0, 0))
    return [command for command in rcon.sent if " forceload add " not in command and " if loaded " not in command]

def replay(job):
    out = {"prepare": [], "polls": []}
    try:
        played(job, out)
    except Exception as error:
        out = {"prepare": out["prepare"], "polls": out["polls"], "error": {"name": type(error).__name__, "message": str(error)}}
    return out

def played(job, out):
    rcon, player, chat = Answers({}), job["player"], []
    events = lambda: [{"type": "chat", **line} for line in chat]
    verifier = None
    if job["kind"] == "milestones":
        score = early_game.Milestones(TASKS[job["task"]])
    elif job["kind"] == "reach":
        score = reach.Reach(Scene.from_seed(job["family"], job["seed"]), reach.ReachTask(job["stall_s"]))
    else:
        task = bench_tasks.TASKS[job["task"]]
        verifier = task.drawn(job["seed"]).verifier(events)
        score = bench.Travelled(bench.OneLife(verifier) if task.rules.one_life else verifier, tuple(job["start"]))
    rcon.table = job["prepare"]
    if verifier is not None:
        verifier.prepare(rcon, player)
    out["prepare"] = rcon.sent
    for poll in job["polls"]:
        rcon.table, rcon.sent, chat[:] = poll["replies"], [], poll["chat"]
        score.poll(rcon, player, poll["at"], tuple(poll["position"]))
        end = score.end(poll["at"])
        out["polls"].append({"commands": rcon.sent, "end": end})
        if end:
            break
    out["fields"] = json.loads(json.dumps(score.fields(), default=dict))
    rcon.table, rcon.sent = job["clear"], []
    if verifier is not None:
        verifier.clear(rcon)
    out["clear"] = rcon.sent

print(json.dumps({
    "tasks": {name: task_data(task) for name, task in bench_tasks.TASKS.items()},
    "verifiers": {"early_game": early_game.VERIFIER, "reach": {str(stall): reach.ReachTask(stall).verifier for stall in request["stalls"]}, "bench": {name: bench.verifier_id(task) for name, task in bench_tasks.TASKS.items()}},
    "draws": {f"{name}:{seed}": guarded(lambda: python_draws.draw(name, seed)) for name, seed in request["draws"]},
    "setups": {f"{name}:{seed}": guarded(lambda: setup(name, seed)) for name, seed in request["setups"]},
    "scenes": {f"{family}:{seed}": guarded(lambda: scene(family, seed)) for family, seed in request["scenes"]},
    "replays": {job["run"]: replay(job) for job in request["replays"]},
}))
`;

class PythonFailed extends Schema.TaggedError<PythonFailed>()("PythonFailed", { stderr: Schema.String }) {
	override get message(): string {
		return `the Python tasks failed: ${this.stderr}`;
	}
}

const python = (checkout: string, request: Json) =>
	Effect.tryPromise({
		try: async () => {
			const child = Bun.spawn(["python3", "-c", PYTHON, checkout, REPO], { stdin: new TextEncoder().encode(JSON.stringify(request)), stdout: "pipe", stderr: "pipe" });
			const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);

			if (code !== 0) throw new Error(err.trim().split("\n").slice(-3).join(" "));

			const parsed: Json = JSON.parse(out);

			return isFields(parsed) ? parsed : {};
		},
		catch: (error) => new PythonFailed({ stderr: String(error) }),
	});

const pythonCheckout = (revision: string) =>
	Effect.acquireRelease(
		Effect.tryPromise({
			try: async () => {
				const directory = await mkdtemp(join(tmpdir(), "compare-play-"));
				const archive = Bun.spawn(["git", "-C", REPO, "archive", revision, "liveeval", "tools", "sandbox"], { stdout: "pipe", stderr: "inherit" });
				const unpack = Bun.spawn(["tar", "-x", "-C", directory], { stdin: archive.stdout, stderr: "inherit" });

				if ((await archive.exited) !== 0 || (await unpack.exited) !== 0) throw new Error(`git archive ${revision} failed`);

				return directory;
			},
			catch: (error) => new PythonFailed({ stderr: String(error) }),
		}),
		(directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
	);

const Tick = Schema.Struct({ type: Schema.Literal("tick"), ms: Schema.Number, player: Schema.String, x: Schema.Number, y: Schema.Number, z: Schema.Number });

const Said = Schema.Struct({ type: Schema.Literal("chat"), ms: Schema.Number, player: Schema.String, message: Schema.String });

const Started = Schema.Struct({ type: Schema.Literal("run_start"), ms: Schema.Number });

const decodeEvent = Schema.decodeUnknownOption(Schema.Union([Tick, Said, Started]));

/** What the server recorded of a run: when it started, the player's positions and the chat, each in server order. */
interface Telemetry {
	readonly startMs: number;
	readonly ticks: ReadonlyArray<typeof Tick.Type>;
	readonly chat: ReadonlyArray<typeof Said.Type>;
}

const telemetryOf = (text: string, player: string): Telemetry | undefined => {
	const events = serverEvents(text).flatMap((event) => Option.toArray(decodeEvent(event)));
	const started = events.find((event) => event.type === "run_start");
	const ticks = events.flatMap((event) => (event.type === "tick" && event.player === player ? [event] : []));
	const chat = events.flatMap((event) => (event.type === "chat" ? [event] : []));

	return started === undefined || ticks.length === 0 ? undefined : { startMs: started.ms, ticks, chat };
};

export interface Poll {
	readonly at: number;
	readonly position: readonly [number, number, number];
	readonly chat: ReadonlyArray<{ readonly player: string; readonly message: string }>;
}

/** A poll every `pollS` of the run's `runS`, each with the last recorded position and the chat so far at that time. */
const pollsOf = (telemetry: Telemetry, pollS: number, runS: number): ReadonlyArray<Poll> =>
	Array.from({ length: Math.floor(runS / pollS + 1e-9) + 1 }, (_, k) => {
		const at = k * pollS;
		const until = telemetry.startMs + at * 1000;
		const tick = telemetry.ticks.findLast((each) => each.ms <= until) ?? telemetry.ticks[0];

		return {
			at,
			position: tick === undefined ? [0, 0, 0] : [tick.x, tick.y, tick.z],
			chat: telemetry.chat.filter((line) => line.ms <= until).map(({ player, message }) => ({ player, message })),
		};
	});

/**
 * The game's answers in a replay, made up from what the verifier asks for and how far through the run a poll is (`f`, 0 to 1): what is
 * counted climbs to the verifier's goal and past it, an advancement comes at half time, a one-life run's player dies at 0.3. Positions
 * and chat are the recorded ones; these are what the telemetry does not hold. Both sides get the same answers.
 */
export interface World {
	readonly count: (item: string, f: number) => number;
	readonly advanced: (advancement: string, f: number) => boolean;
	readonly score: (objective: string, f: number) => number | undefined;
	readonly position: (name: string) => readonly [number, number, number] | undefined;
}

const milestonesWorld: World = {
	count: (item, f) => {
		const index = MILESTONES.findIndex((milestone) => milestone.item === item);

		return index >= 0 && f >= (index + 1) / 8 && f < (index + 3) / 8 ? 1 : 0;
	},
	advanced: (advancement, f) => f >= (MILESTONES.findIndex((milestone) => milestone.advancement === advancement) + 1) / 8,
	score: () => undefined,
	position: () => undefined,
};

const benchWorld = (spec: VerifierSpec, oneLifeRun: boolean, other: readonly [number, number, number] | undefined): World => ({
	count: (_item, f) => (spec.kind === "Holds" ? Math.floor(f * (spec.at_least + 1)) : 0),
	advanced: (_advancement, f) => f >= 0.5,
	score: (objective, f) => {
		if (objective === "deaths") return oneLifeRun && f >= 0.3 ? 1 : undefined;

		if (spec.kind === "Score") return spec.exactly ? Math.min(spec.at_least, Math.floor(f * 3 * spec.at_least)) : Math.floor(f * 2 * spec.at_least);

		return Math.floor(f * f * 40 * (Number(objective.replace("bench_rate", "")) + 1));
	},
	position: (name) => (spec.kind === "Near" && name === spec.other ? other : undefined),
});

const answer =
	(world: World, f: number) =>
	(command: string): string => {
		const words = command.split(" ");
		const [verb, first, second, third] = words;
		const advancement = /^execute if entity @a\[name=(\S+),advancements=\{(\S+)=true\}\]$/.exec(command);

		if (verb === "clear" && words.length === 4 && first !== undefined && second !== undefined) return `Found ${world.count(second, f)} matching item(s) on player ${first}`;

		if (advancement?.[2] !== undefined) return world.advanced(advancement[2], f) ? "Test passed" : "Test failed";

		if (verb === "scoreboard" && first === "players" && third !== undefined) {
			const objective = words[4] ?? "";
			const value = world.score(objective, f);

			return value === undefined ? `Can't get value of ${objective} for ${third}; none is set` : `${third} has ${value} [${objective}]`;
		}

		if (verb === "scoreboard" && first === "objectives") return `${second === "add" ? "Created" : "Removed"} objective [${third}]`;
		const entity = words[3] ?? "";
		const where = verb === "data" ? world.position(entity) : undefined;

		return where === undefined ? `Unknown or incomplete command: ${command}` : `${entity} has the following entity data: [${where.map((n) => `${n.toFixed(3)}d`).join(", ")}]`;
	};

interface Replayed {
	readonly job: Json;
	readonly result: Json;
}

const replayed = (job: Json, result: Json): Replayed => ({ job, result });

/**
 * Plays the verifier `build` makes over the run's polls, as `watch` does, until a poll ends it. Every command is answered from `world`;
 * each poll's commands and their answers go to Python with the poll, so both sides see the same game.
 */
export const replay = (
	run: string,
	kind: Schema.JsonObject,
	build: (chat: Chat) => Scoring,
	spec: VerifierSpec | undefined,
	world: World,
	player: string,
	pollsAt: (pollS: number) => ReadonlyArray<Poll>,
) =>
	Effect.gen(function* () {
		let heard: ReadonlyArray<ChatLine> = [];
		const scoring = build(Effect.sync(() => heard));
		const polls = pollsAt(scoring.pollS);
		const fraction = (k: number) => (polls.length <= 1 ? 1 : k / (polls.length - 1));
		const tabled = (rcon: ScriptedRcon, reply: (command: string) => string): Json => Object.fromEntries(rcon.commands.map((command) => [command, reply(command)]));
		const setup = scriptedRcon(answer(world, 0));

		if (spec !== undefined) yield* Effect.provide(prepare(spec), setup.layer);
		let score = scoring;
		const played: Array<Json> = [];
		const asked: Array<Json> = [];

		for (const [k, poll] of polls.entries()) {
			const reply = answer(world, fraction(k));
			const rcon = scriptedRcon(reply);

			heard = poll.chat;

			const polled = yield* Effect.provide(score.poll(player, poll.at, poll.position), rcon.layer).pipe(
				Effect.map((next) => ({ next })),
				Effect.catch((error) => Effect.succeed({ error: { name: error._tag, message: error.message } })),
			);

			asked.push({ at: poll.at, position: [...poll.position], chat: poll.chat.map(({ player: who, message }) => ({ player: who, message })), replies: tabled(rcon, reply) });

			if ("error" in polled) {
				return replayed({ run, player, ...kind, prepare: tabled(setup, answer(world, 0)), clear: {}, polls: asked }, { prepare: [...setup.commands], polls: played, error: polled.error });
			}

			score = polled.next;
			const end = score.end(poll.at) ?? null;

			played.push({ commands: [...rcon.commands], end });

			if (end !== null) break;
		}

		const after = scriptedRcon(answer(world, 1));

		if (spec !== undefined) yield* Effect.provide(clear(spec), after.layer);

		return replayed(
			{ run, player, ...kind, prepare: tabled(setup, answer(world, 0)), clear: tabled(after, answer(world, 1)), polls: asked },
			{ prepare: [...setup.commands], polls: played, fields: jsonOf(score.fields), clear: [...after.commands] },
		);
	});

/** A scene Python drew has a task version without the family's revision; TypeScript draws from revision 1 (#187), a scene Python has not. */
const drawnByPython = ({ task }: RunRecord): boolean => task.version === taskVersion(task.scene_digest, task.objective, task.cap_s, 0);

/**
 * Bench runs and runs of a scene family; the rest, as free play, have no task or scene to compare, and are counted by family. Of the scene
 * runs, only those on a scene Python drew are compared with Python's scene.
 */
export const playable = <Run extends { readonly record: RunRecord }>(runs: ReadonlyArray<Run>) => {
	const isScene = (family: string): boolean => FAMILIES.some((known) => known === family);
	const others = runs.flatMap(({ record }) => (record.task.family === "bench" || isScene(record.task.family) ? [] : [record.task.family]));
	const scenes = runs.filter(({ record }) => isScene(record.task.family));

	return {
		bench: runs.filter(({ record }) => record.task.family === "bench"),
		scenes,
		pythonScenes: scenes.filter(({ record }) => drawnByPython(record)),
		skipped: new Map(others.map((family) => [family, others.filter((other) => other === family).length])),
	};
};

const drawnNote = (count: number): string => (count === 0 ? "" : `, ${count} on scenes TypeScript drew (no Python scene to compare)`);

const skippedNote = (skipped: ReadonlyMap<string, number>): string =>
	skipped.size === 0 ? "" : `, skipped ${[...skipped].map(([family, count]) => `${count} ${family}`).join(", ")} (no bench task or scene family to replay)`;

export const recordsUnder = (logs: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const runsDir = join(logs, "runs");
		const entries = yield* fs.readDirectory(runsDir).pipe(Effect.orElseSucceed(() => []));

		const read = yield* Effect.forEach(entries.toSorted(), (entry) =>
			readRecord(join(runsDir, entry, RECORD_FILE)).pipe(
				Effect.map((record) => [{ dir: join(runsDir, entry), record }]),
				Effect.orElseSucceed(() => []),
			),
		);

		return read.flat();
	});

const entryOf = (fields: Json, key: string): Json => (isFields(fields) ? (fields[key] ?? null) : null);

const deltas = (run: string, prefix: string, old: Json, now: Json): ReadonlyArray<Difference> => diff(old, now, prefix, false).map((delta) => ({ ...delta, run }));

/** A replay that fails on either side is a difference however alike the failures are; `known.json` can list it, with the reason it is right. */
export const replayDeltas = (run: string, old: Json, now: Json): ReadonlyArray<Difference> => {
	const failure = [old, now].map((side) => entryOf(side, "error"));
	const failed = failure.some((error) => error !== null) ? [{ run, path: "replay#/error", old: Option.some(failure[0] ?? null), new: Option.some(failure[1] ?? null) }] : [];

	return [...failed, ...deltas(run, "replay#", old, now).filter((delta) => !delta.path.startsWith("replay#/error"))];
};

const jsonOf = <Value>(value: Value): Json => JSON.parse(JSON.stringify(value ?? null));

const decodeScene = Schema.decodeUnknownOption(Scene);

const decodeDraw = Schema.decodeUnknownOption(Draw);

const encodeDraw = Schema.encodeSync(Draw);

const seedOf = (record: RunRecord): number => Number(record.task.seed);

const sceneOf = (python: Json): Option.Option<Scene> => decodeScene(isFields(python) ? { ...python, revision: 0 } : python);

const drawPart = (python: Json): Json => {
	if (!isFields(python)) return python;
	const { objective = null, setup = null, bots = null, drawn = null, verifier = null } = python;

	return { objective, setup, bots, drawn, verifier };
};

const compareRoot = (logs: string, checkout: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const runs = yield* recordsUnder(logs);
		const { bench, scenes: families, pythonScenes, skipped } = playable(runs);
		const draws = [...new Set(bench.map(({ record }) => `${record.task.name}:${seedOf(record)}`))].map((key) => key.split(":").map((part, index) => (index === 1 ? Number(part) : part)));
		const scenes = [...new Set(pythonScenes.map(({ record }) => `${record.task.family}:${seedOf(record)}`))].map((key) => key.split(":").map((part, index) => (index === 1 ? Number(part) : part)));
		const stalls = [...new Set([60, ...families.flatMap(({ record }) => (record.outcome === "scored" && record.verifier.reach ? [record.verifier.reach.stall_s] : []))])];
		const first = yield* python(checkout, { draws, setups: draws, scenes, stalls, replays: [] });
		const differences: Array<Difference> = [];
		const pythonTasks = entryOf(first, "tasks");

		for (const task of TASKS) {
			const old = entryOf(pythonTasks, task.name);
			const now = jsonOf({ name: task.name, cap_s: task.cap_s, revision: task.revision, rules: task.rules, criteria: task.criteria });

			differences.push(...deltas("-", `tasks#/${task.name}`, old, now));
		}

		const verifiers = entryOf(first, "verifiers");
		const benchIds = Object.fromEntries(TASKS.map((task) => [task.name, verifierId(task.name, Number(entryOf(entryOf(pythonTasks, task.name), "revision")))]));
		const now = { early_game: VERIFIER, reach: Object.fromEntries(stalls.map((stall) => [String(stall), verifierOf(reachTask(stall))])), bench: benchIds };

		differences.push(...deltas("-", "verifier ids#", verifiers, jsonOf(now)));

		for (const [name, seed] of draws) {
			const key = `${name}:${seed}`;
			const old = entryOf(entryOf(first, "draws"), key);
			const task = taskNamed(String(name));
			const decoded = decodeDraw(drawPart(old));

			if (task === undefined || Option.isNone(decoded)) {
				differences.push({ run: key, path: "draw#/undecodable", old: Option.some(old), new: Option.none() });
				continue;
			}

			differences.push(...deltas(key, "draw#", drawPart(old), jsonOf(encodeDraw(decoded.value))));

			if (task.play.kind === "fixed") differences.push(...deltas(key, "fixed draw#", drawPart(old), jsonOf(encodeDraw(yield* drawTask(task, Number(seed))))));
			const setup = [...rulesCommands(task.rules), ...decoded.value.setup.map((step) => placed([0, 0], step))];

			differences.push(...deltas(key, "setup#", entryOf(entryOf(first, "setups"), key), setup));
		}

		const recordedDigests = new Map(pythonScenes.map(({ record }) => [`${record.task.family}:${seedOf(record)}`, record.task.scene_digest]));

		for (const [family, seed] of scenes) {
			const key = `${family}:${seed}`;
			const old = entryOf(entryOf(first, "scenes"), key);
			const scene = sceneOf(old);

			if (Option.isNone(scene)) {
				differences.push({ run: key, path: "scene#/undecodable", old: Option.some(old), new: Option.none() });
				continue;
			}

			const s = scene.value;
			const targeted = !isTargetless(s.family);

			const nowScene = {
				commands: commands(s),
				digest: digest(s),
				problems: problems(s),
				ground_y: groundY(s),
				target: targeted ? [...target(s)] : null,
				path_length: targeted ? (pathLength(s) ?? null) : null,
			};

			const oldScene = Object.fromEntries(Object.keys(nowScene).map((field) => [field, entryOf(old, field)]));

			differences.push(...deltas(key, "scene#", oldScene, nowScene), ...deltas(key, "scene#/recorded_digest", recordedDigests.get(key) ?? null, digest(s)));
		}

		const jobs: Array<Replayed> = [];

		for (const { dir, record } of [...bench, ...families]) {
			if (record.outcome !== "scored") continue;
			const player = record.trial.player;
			const telemetry = telemetryOf(yield* fs.readFileString(join(dir, "server.jsonl")).pipe(Effect.orElseSucceed(() => "")), player);

			if (telemetry === undefined) continue;
			const run = record.trial.run_id;
			const [x0, y0, z0] = [telemetry.ticks[0]?.x ?? 0, telemetry.ticks[0]?.y ?? 0, telemetry.ticks[0]?.z ?? 0];
			const seed = seedOf(record);
			const pollsAt = (pollS: number) => pollsOf(telemetry, pollS, record.verifier.run_s);

			if (record.task.family === "bench") {
				const draw = decodeDraw(drawPart(entryOf(entryOf(first, "draws"), `${record.task.name}:${seed}`)));
				const task = taskNamed(record.task.name);

				if (Option.isNone(draw) || task === undefined) continue;
				const { verifier: spec, bots } = draw.value;
				const bot = bots[0];
				const world = benchWorld(spec, task.rules.one_life, bot === undefined ? undefined : [x0 + bot.dx, y0, z0 + bot.dz]);

				jobs.push(yield* replay(run, { kind: "bench", task: task.name, seed, start: [x0, z0] }, (chat) => benchScoring(spec, chat, [x0, z0], task.rules.one_life), spec, world, player, pollsAt));
			} else if (record.task.family === "early_game") {
				const task = record.task.name === "table" ? EARLY_GAME_TASKS.table : EARLY_GAME_TASKS.pickaxe;

				jobs.push(yield* replay(run, { kind: "milestones", task: task.name }, () => milestones(task), undefined, milestonesWorld, player, pollsAt));
			} else if (drawnByPython(record)) {
				const scene = sceneOf(entryOf(entryOf(first, "scenes"), `${record.task.family}:${seed}`));
				const stall = record.verifier.reach?.stall_s ?? 60;

				if (Option.isNone(scene)) continue;

				jobs.push(yield* replay(run, { kind: "reach", family: record.task.family, seed, stall_s: stall }, () => reach(scene.value, reachTask(stall)), undefined, milestonesWorld, player, pollsAt));
			}
		}

		const second = yield* python(checkout, { draws: [], setups: [], scenes: [], stalls: [], replays: jobs.map(({ job }) => job) });

		for (const { job, result } of jobs) {
			const run = String(entryOf(job, "run"));

			differences.push(...replayDeltas(run, entryOf(entryOf(second, "replays"), run), result));
		}

		return {
			root: logs,
			requests: TASKS.length + draws.length * 3 + scenes.length + jobs.length,
			statuses: `${runs.length} records, ${draws.length} bench draws, ${scenes.length} scenes, ${jobs.length} verifier replays${drawnNote(families.length - pythonScenes.length)}${skippedNote(skipped)}`,
			differences,
		} satisfies Findings;
	});

export const play = Command.make(
	"play",
	{
		roots,
		known: knownFile,
		python: Flag.String("python").pipe(
			Flag.optional,
			Flag.withDescription(`a checkout with the Python tasks (default: liveeval/, tools/ and sandbox/ of the ${PYTHON_DRAWS} tag, unpacked to a temporary directory)`),
		),
	},
	(flags) =>
		Effect.scoped(
			Effect.gen(function* () {
				const checkout = yield* Option.match(flags.python, { onNone: () => pythonCheckout(PYTHON_DRAWS), onSome: Effect.succeed });
				const all = yield* Effect.forEach(flags.roots, (logs) => compareRoot(logs, checkout));

				return yield* conclude(flags.known, all);
			}),
		),
);
