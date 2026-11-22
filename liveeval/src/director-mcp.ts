#!/usr/bin/env bun
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Rcon, rconTarget } from "@lamo/tools/rcon";
import { Sets } from "@lamo/tools/site";
import { Effect, Result, Schema } from "effect";
import {
	agentActivity,
	type ChatLine,
	DIRECTOR,
	directorSay,
	listFiles,
	newestScreen,
	offline,
	parseChat,
	type PlayerNow,
	playerLine,
	readPlayer,
	rosterNames,
	sharedPath,
	tryOr,
} from "./director.ts";
import { encodeSpec, loadSpec } from "./run-spec.ts";
import { memberRunId, TEAM_FILES } from "./team.ts";
import { serverDir, templatesDir } from "./worlds.ts";

/**
 * The director's MCP server (ADR-0049): a stdio JSON-RPC server, one message a line, through which an agent outside the game (an OpenClaw director) runs the swarm. It starts and
 * stops team runs from the director's base spec, reads each player's state and screen, the team's chat, the shared folder and the score, and says things in chat as `<director>`.
 * Keys and the RCON password stay in this process: nothing it answers holds them.
 *
 * `bun liveeval/src/director-mcp.ts --state DIR`: `DIR/director.json` is the config; DIR also holds the current run, the check-in cursor and the specs the server wrote.
 * Several copies may run at once (one per OpenClaw session): all they keep is in DIR.
 */

const PROTOCOL_VERSION = "2025-06-18";

const TemplateName = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)));

/**
 * `director.json`: the checkout the runs are played from; the base spec of the team runs (a team run of free play, relative to the config; its AI config inline or
 * by an absolute path); the template that keeps the swarm's world between runs (`world`: each run plays it once it exists, the base spec's template before, and saves its
 * world as it); the longest run in seconds; the set's live lock, which a run holds while it plays; its memory limit; and where screens are copied for posting.
 */
const Config = Schema.Struct({
	checkout: Schema.String,
	spec: Schema.String,
	world: Schema.optionalKey(TemplateName),
	max_seconds: Schema.Number,
	lock: Schema.String,
	memory_max: Schema.optionalKey(Schema.String),
	shots: Schema.String,
});

type Config = typeof Config.Type;

/** The run this director started last: its systemd unit, its spec's label, the spec file, when it started, and the team run's id once its directory is there. */
const Current = Schema.Struct({ unit: Schema.String, label: Schema.String, spec: Schema.String, started_at: Schema.String, team_run_id: Schema.NullOr(Schema.String) });

type Current = typeof Current.Type;

/** What the last check-in saw of the current team run: the chat log's lines, each player's deaths, the milestones reached, and whether the run had ended. */
const Cursor = Schema.Struct({
	team_run_id: Schema.String,
	chat: Schema.Number,
	deaths: Schema.Record(Schema.String, Schema.Number),
	milestones: Schema.Array(Schema.String),
	ended: Schema.Boolean,
});

type Cursor = typeof Cursor.Type;

const Score = Schema.Struct({
	done: Schema.Boolean,
	time_to_done_s: Schema.NullOr(Schema.Number),
	milestones: Schema.Record(Schema.String, Schema.Number),
	rewards: Schema.Record(Schema.String, Schema.Number),
});

/** `live.json`, which the runner rewrites after each poll of the score. */
const Live = Schema.Struct({ elapsed_s: Schema.Number, seconds: Schema.Number, score: Score, ended: Schema.Union([Schema.Boolean, Schema.String]), chat_lines: Schema.Number });

/** `team.json`, the team run's record at its end. */
const Final = Schema.Struct({
	outcome: Schema.String,
	end: Schema.optionalKey(Schema.String),
	run_s: Schema.optionalKey(Schema.Number),
	score: Schema.optionalKey(Score),
	failure: Schema.optionalKey(Schema.Struct({ type: Schema.String, message: Schema.String })),
});

/** What a team run's own spec says that the director reads: its set, template and whether its players read coordinates. */
const TeamSpec = Schema.Struct({
	set: Schema.String,
	play: Schema.Struct({ template: Schema.optionalKey(Schema.String), objective: Schema.optionalKey(Schema.String) }),
	agent: Schema.Struct({ coordinates: Schema.optionalKey(Schema.Boolean) }),
});

const readJson = <S extends Schema.Codec<unknown, unknown>>(schema: S, file: string): S["Type"] | undefined =>
	tryOr(() => Result.getOrElse(Schema.decodeUnknownResult(Schema.fromJsonString(schema))(readFileSync(file, "utf8")), () => undefined), undefined);

const writeJson = <A>(file: string, value: A): void => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

interface Ran {
	readonly code: number;
	readonly out: string;
}

const run = (argv: ReadonlyArray<string>): Ran => {
	const done = Bun.spawnSync([...argv], { stdout: "pipe", stderr: "pipe" });

	return { code: done.exitCode, out: `${done.stdout.toString()}${done.stderr.toString()}`.trim() };
};

const stampOf = (date: Date): string => date.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

/** What a call answers: text, and an image for a screen. */
type Content = { readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly data: string; readonly mimeType: "image/jpeg" };

interface ToolResult {
	readonly content: ReadonlyArray<Content>;
	readonly isError?: true;
}

const text = (value: string): ToolResult => ({ content: [{ type: "text", text: value }] });

const failed = (value: string): ToolResult => ({ content: [{ type: "text", text: value }], isError: true });

const textOf = (result: ToolResult): string => result.content.map((each) => (each.type === "text" ? each.text : "")).join("\n");

const chatText = (line: ChatLine): string => `#${line.n} ${line.time.slice(11, 19)} <${line.from}> ${line.text}`;

/** One team run's director: the runs it starts and what it reads of them. */
export class Director {
	readonly #state: string;

	readonly #config: Config;

	readonly #configFile: string;

	constructor(state: string) {
		this.#state = state;
		this.#configFile = join(state, "director.json");
		const config = readJson(Config, this.#configFile);

		if (config === undefined) throw new Error(`${this.#configFile} is missing or not a director config (checkout, spec, max_seconds, lock, shots; world optional)`);
		this.#config = { ...config, checkout: resolve(state, config.checkout), spec: resolve(state, config.spec), shots: resolve(state, config.shots) };
	}

	get #runs(): string {
		return join(this.#config.checkout, "logs", "runs");
	}

	get #agentRuns(): string {
		return join(this.#config.checkout, "logs", "programming-runs");
	}

	get #current(): Current | undefined {
		return readJson(Current, join(this.#state, "current.json"));
	}

	/** The team run's directory of the current run, found by its spec's label, which ends the run's id, once the runner made it. */
	#teamDir(): string | undefined {
		const current = this.#current;

		if (current === undefined) return undefined;

		if (current.team_run_id !== null) return join(this.#runs, current.team_run_id);

		const found = tryOr(() => readdirSync(this.#runs), []).find((name) => name.endsWith(`-${current.label}`) && existsSync(join(this.#runs, name, TEAM_FILES.roster)));

		if (found === undefined) return undefined;
		writeJson(join(this.#state, "current.json"), { ...current, team_run_id: found });

		return join(this.#runs, found);
	}

	#unitState(unit: string): string {
		return run(["systemctl", "--user", "is-active", unit]).out.split("\n")[0] ?? "unknown";
	}

	#active(): boolean {
		const current = this.#current;

		return current !== undefined && ["active", "activating", "deactivating"].includes(this.#unitState(current.unit));
	}

	/** The templates directory of `set`, as liveeval finds it. */
	#templates(set: string): string {
		const settings = tryOr(() => readFileSync(set === "lamo" ? join(this.#config.checkout, "run", "site.env") : join(this.#config.checkout, "run", "sets", `${set}.env`), "utf8"), "");
		const configured = /^MC_SERVER_DIR=["']?([^"'\n]*)["']?$/m.exec(settings)?.[1];

		return templatesDir(serverDir(this.#config.checkout, configured), process.env["MC_BENCH_TEMPLATES"]);
	}

	/** Starts a team run of `objective` from the base spec for `seconds`, at most the config's longest, under a systemd unit that holds the set's live lock. */
	start(objective: string, seconds: number | undefined, advancement: string | undefined): ToolResult {
		if (this.#active()) return failed(`a run is going already (unit ${this.#current?.unit}): stop it first`);
		const loaded = loadSpec(this.#config.spec);

		if (Result.isFailure(loaded)) return failed(`the base spec is not a run spec: ${loaded.failure.message}`);
		const base = loaded.success;

		if (base.play.kind !== "free" || base.team === undefined) return failed(`the base spec ${this.#config.spec} is not a team run of free play`);

		if (run(["flock", "-n", this.#config.lock, "true"]).code !== 0) return failed(`the set is busy: another live run holds ${this.#config.lock}; try again later`);
		const now = new Date();
		const label = `director-${stampOf(now)}`;
		const { world } = this.#config;
		const keptWorld = world !== undefined && existsSync(join(this.#templates(base.set), world, "template.json"));
		const play = { ...base.play, objective, template: keptWorld ? world : base.play.template };

		if (advancement !== undefined) play.advancement = advancement;
		const team = { ...base.team };

		if (world !== undefined) team.save_world_as = world;
		const spec = { ...base, label, seconds: Math.min(seconds ?? this.#config.max_seconds, this.#config.max_seconds), play, team };
		const specFile = join(this.#state, "specs", `${label}.json`);

		writeJson(specFile, encodeSpec(spec));
		const unit = `lamo-director-${stampOf(now)}`;

		const started = run([
			"systemd-run",
			"--user",
			`--unit=${unit}`,
			"--collect",
			"-p",
			`MemoryMax=${this.#config.memory_max ?? "6G"}`,
			`--working-directory=${this.#config.checkout}`,
			...["PATH", "HOME", "XDG_RUNTIME_DIR"].flatMap((name) => {
				const value = process.env[name];

				return value === undefined ? [] : [`--setenv=${name}=${value}`];
			}),
			"flock",
			"-o",
			this.#config.lock,
			"nix",
			"develop",
			"-c",
			"bun",
			"liveeval/src/cli.ts",
			"run",
			specFile,
		]);

		if (started.code !== 0) return failed(`systemd-run failed: ${started.out}`);
		writeJson(join(this.#state, "current.json"), { unit, label, spec: specFile, started_at: now.toISOString(), team_run_id: null } satisfies Current);

		return text(
			`started ${label} (unit ${unit}): ${spec.seconds} s on template ${play.template ?? "?"}${keptWorld ? " (the swarm's kept world)" : ""}${world === undefined ? "" : `, saved as ${world} at the end`}. Players join over the next minute or two; team_status shows them.`,
		);
	}

	/** Asks the current run to stop as Ctrl-C does: the score so far is kept, and the world saved and put back. */
	stop(): ToolResult {
		const current = this.#current;

		if (current === undefined || !this.#active()) return failed("no run is going");
		const group = run(["systemctl", "--user", "show", "-p", "ControlGroup", "--value", current.unit]).out;

		const pids = tryOr(() => readFileSync(join("/sys/fs/cgroup", group, "cgroup.procs"), "utf8"), "")
			.split("\n")
			.filter((pid) => /^\d+$/.test(pid) && tryOr(() => readFileSync(`/proc/${pid}/cmdline`, "utf8"), "").includes("liveeval/src/cli.ts\0run\0"));

		if (pids.length === 0) return failed(`no liveeval process in unit ${current.unit} yet`);

		for (const pid of pids) process.kill(Number(pid), "SIGINT");

		return text(`asked ${current.label} to stop; it scores, saves the world and puts it back within a minute or two`);
	}

	/** The team run's state: whether it goes on, its score, and a line per player with what its agent did last. */
	async status(): Promise<ToolResult> {
		const current = this.#current;
		const teamDir = this.#teamDir();

		if (current === undefined) return text("no run yet");

		if (teamDir === undefined) {
			const state = this.#unitState(current.unit);
			const log = run(["journalctl", "--user", "-u", current.unit, "-n", "12", "--no-pager", "-o", "cat"]).out;

			return text(`${current.label}: unit ${state}, no team directory yet${state === "active" ? " (setting up)" : `; its log ends:\n${log}`}`);
		}

		const players = await this.#players(teamDir);
		const teamRunId = basename(teamDir);
		const agentLines = players.map((now) => `${playerLine(now)}\n  agent: ${agentActivity(join(this.#agentRuns, memberRunId(teamRunId, now.name)))}`);

		return text([this.#runLine(current, teamDir), this.#scoreLine(teamDir), ...agentLines].join("\n"));
	}

	#runLine(current: Current, teamDir: string): string {
		const final = readJson(Final, join(teamDir, TEAM_FILES.record));
		const objective = readJson(TeamSpec, join(teamDir, "spec.json"))?.play.objective;
		const head = `${current.label} (${basename(teamDir)}), objective ${JSON.stringify(objective ?? "?")}`;

		if (final !== undefined) return `${head}: ended (${final.end ?? final.outcome}) after ${final.run_s ?? "?"} s`;

		return `${head}: ${this.#active() ? "playing" : "stopped"}, started ${((Date.now() - Date.parse(current.started_at)) / 60_000).toFixed(1)} min ago`;
	}

	#scoreLine(teamDir: string): string {
		const final = readJson(Final, join(teamDir, TEAM_FILES.record));
		const live = readJson(Live, join(teamDir, "live.json"));

		if (final !== undefined) return `final score: ${JSON.stringify(final.score ?? final.failure)}`;

		return live === undefined ? "score: none yet" : `score so far (${Math.round(live.elapsed_s)} of ${live.seconds} s, ${live.chat_lines} chat lines): ${JSON.stringify(live.score)}`;
	}

	#milestones(teamDir: string): ReadonlyArray<string> {
		const score = readJson(Final, join(teamDir, TEAM_FILES.record))?.score ?? readJson(Live, join(teamDir, "live.json"))?.score;

		return Object.keys(score?.milestones ?? {});
	}

	/** Each player's state, from the server; its position when the run gives its players coordinates. */
	async #players(teamDir: string): Promise<ReadonlyArray<PlayerNow>> {
		const spec = readJson(TeamSpec, join(teamDir, "spec.json"));
		const names = rosterNames(teamDir).filter((name) => name !== DIRECTOR);

		if (spec === undefined) return names.map((name) => offline(name, 0));
		const coordinates = spec.agent.coordinates === true;
		const root = this.#config.checkout;

		const reads = Effect.scoped(
			Effect.gen(function* () {
				const sets = yield* Sets;
				const target = yield* rconTarget(yield* sets.named(spec.set), root);

				return yield* Effect.provide(
					Effect.forEach(names, (name) => readPlayer(name, coordinates)),
					Rcon.layer(target),
				);
			}),
		).pipe(Effect.provide(Sets.layer(root, process.env)), Effect.provide(BunServices.layer));

		const read = await Effect.runPromise(Effect.result(reads));

		return Result.isSuccess(read) ? read.success : names.map((name) => offline(name, 0));
	}

	/** What changed since the last check-in, then the status: new chat, deaths, milestones, and the run's end. */
	async checkIn(): Promise<ToolResult> {
		const teamDir = this.#teamDir();

		if (teamDir === undefined) return this.status();
		const teamRunId = basename(teamDir);
		const cursorFile = join(this.#state, "check-in.json");
		const saved = readJson(Cursor, cursorFile);
		const before: Cursor = saved?.team_run_id === teamRunId ? saved : { team_run_id: teamRunId, chat: 0, deaths: {}, milestones: [], ended: false };
		const chat = parseChat(tryOr(() => readFileSync(join(teamDir, TEAM_FILES.chat), "utf8"), ""));
		const players = await this.#players(teamDir);
		const milestones = this.#milestones(teamDir);
		const ended = existsSync(join(teamDir, TEAM_FILES.record));

		const news = [
			...chat.filter((line) => line.n > before.chat).map(chatText),
			...players.filter((now) => now.deaths > (before.deaths[now.name] ?? 0)).map((now) => `${now.name} died (${now.deaths} deaths so far)`),
			...milestones.filter((name) => !before.milestones.includes(name)).map((name) => `milestone reached: ${name}`),
			...(ended && !before.ended ? ["the run ended"] : []),
		];

		writeJson(cursorFile, {
			team_run_id: teamRunId,
			chat: chat.at(-1)?.n ?? before.chat,
			deaths: Object.fromEntries(players.map((now) => [now.name, Math.max(now.deaths, before.deaths[now.name] ?? 0)])),
			milestones: [...new Set([...before.milestones, ...milestones])],
			ended,
		} satisfies Cursor);

		const changes = news.length === 0 ? "nothing new since the last check-in" : `since the last check-in:\n${news.map((line) => `- ${line}`).join("\n")}`;

		return text(`${changes}\n\n${textOf(await this.status())}`);
	}

	/** A player's newest client screen, copied to the shots folder so a chat channel can post it. */
	screen(player: string): ToolResult {
		const teamDir = this.#teamDir();

		if (teamDir === undefined) return failed("no team run yet");
		const newest = newestScreen(this.#runs, basename(teamDir), player);

		if (newest === undefined) return failed(`no screen of ${player} in ${basename(teamDir)}`);
		const shot = join(this.#config.shots, `${player}-${newest.at}.jpg`);

		mkdirSync(this.#config.shots, { recursive: true });
		copyFileSync(newest.file, shot);

		return {
			content: [
				{ type: "image", data: readFileSync(shot).toString("base64"), mimeType: "image/jpeg" },
				{ type: "text", text: `${player}'s own client screen, ${Math.round((Date.now() - newest.at) / 1000)} s old. To post it, attach the file ${shot}` },
			],
		};
	}

	readChat(since: number, limit: number): ToolResult {
		const teamDir = this.#teamDir();

		if (teamDir === undefined) return failed("no team run yet");
		const lines = parseChat(tryOr(() => readFileSync(join(teamDir, TEAM_FILES.chat), "utf8"), "")).filter((line) => line.n > since);

		return text(lines.length === 0 ? "no chat" : lines.slice(-limit).map(chatText).join("\n"));
	}

	async say(body: string): Promise<ToolResult> {
		const teamDir = this.#teamDir();
		const spec = teamDir === undefined ? undefined : readJson(TeamSpec, join(teamDir, "spec.json"));

		if (teamDir === undefined || spec === undefined || !this.#active()) return failed("no run is going: players hear the director only while they play");
		const said = directorSay(body, new Date().toISOString());

		if (Result.isFailure(said)) return failed(said.failure);
		const root = this.#config.checkout;

		const sent = Effect.scoped(
			Effect.gen(function* () {
				const sets = yield* Sets;
				const target = yield* rconTarget(yield* sets.named(spec.set), root);

				yield* Effect.provide(
					Effect.forEach(said.success.commands, (command) => Rcon.use((rcon) => rcon.command(command))),
					Rcon.layer(target),
				);
			}),
		).pipe(Effect.provide(Sets.layer(root, process.env)), Effect.provide(BunServices.layer));

		const result = await Effect.runPromise(Effect.result(sent));

		if (Result.isFailure(result)) return failed(`the server did not take it: ${result.failure.message}`);
		appendFileSync(join(teamDir, TEAM_FILES.chat), said.success.line);

		return text(`said in chat as <${DIRECTOR}>`);
	}

	#shared(): string | undefined {
		const teamDir = this.#teamDir();

		return teamDir === undefined ? undefined : join(teamDir, TEAM_FILES.shared);
	}

	listTeamFiles(): ToolResult {
		const shared = this.#shared();

		if (shared === undefined) return failed("no team run yet");
		const files = listFiles(shared);

		return text(files.length === 0 ? "/team is empty" : files.map((file) => `/team/${file.path} (${file.bytes} bytes)`).join("\n"));
	}

	readTeamFile(path: string): ToolResult {
		const shared = this.#shared();
		const file = shared === undefined ? undefined : sharedPath(shared, path);

		if (file === undefined) return failed(`${path} is not in /team`);
		const body = tryOr(() => readFileSync(file, "utf8"), undefined);

		if (body === undefined) return failed(`no file ${path}`);

		return text(body.length > 50_000 ? `${body.slice(0, 50_000)}\n[cut at 50,000 characters]` : body);
	}

	/** Writes a file of /team that the players, another user in their containers, can read and replace. */
	writeTeamFile(path: string, body: string): ToolResult {
		const shared = this.#shared();
		const file = shared === undefined ? undefined : sharedPath(shared, path);

		if (shared === undefined || file === undefined) return failed(`${path} is not in /team`);
		mkdirSync(dirname(file), { recursive: true, mode: 0o777 });
		writeFileSync(file, body, { mode: 0o666 });

		return text(`wrote /team/${file.slice(shared.length + 1)} (${body.length} characters)`);
	}

	/** The runs this director started, newest first: label, objective, team run id and final score. */
	pastRuns(limit: number): ToolResult {
		const specs = tryOr(() => readdirSync(join(this.#state, "specs")), [])
			.filter((name) => name.endsWith(".json"))
			.toSorted()
			.toReversed()
			.slice(0, limit);

		const runs = tryOr(() => readdirSync(this.#runs), []);

		const lines = specs.map((name) => {
			const label = name.replace(/\.json$/, "");
			const objective = readJson(TeamSpec, join(this.#state, "specs", name))?.play.objective;
			const teamRunId = runs.find((dir) => dir.endsWith(`-${label}`) && existsSync(join(this.#runs, dir, TEAM_FILES.roster)));
			const final = teamRunId === undefined ? undefined : readJson(Final, join(this.#runs, teamRunId, TEAM_FILES.record));
			const score = final === undefined ? "" : `, ${final.end ?? final.outcome}: ${JSON.stringify(final.score ?? final.failure)}`;

			return `${label}: ${JSON.stringify(objective ?? "?")} -> ${teamRunId ?? "never started"}${score}`;
		});

		return text(lines.length === 0 ? "no runs yet" : lines.join("\n"));
	}
}

const NoArgs = Schema.Struct({});

const StartArgs = Schema.Struct({
	objective: Schema.String.pipe(Schema.check(Schema.isMinLength(3))),
	seconds: Schema.optionalKey(Schema.Number.pipe(Schema.check(Schema.isBetween({ minimum: 60, maximum: 86_400 })))),
	advancement: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isPattern(/^minecraft:[a-z_]+\/[a-z_/]+$/)))),
});

const PlayerArgs = Schema.Struct({ player: Schema.String });

const ReadChatArgs = Schema.Struct({ since: Schema.optionalKey(Schema.Number), limit: Schema.optionalKey(Schema.Number) });

const SayArgs = Schema.Struct({ text: Schema.String });

const PathArgs = Schema.Struct({ path: Schema.String });

const WriteArgs = Schema.Struct({ path: Schema.String, text: Schema.String });

const LimitArgs = Schema.Struct({ limit: Schema.optionalKey(Schema.Number) });

/** A JSON-RPC request or notification, as the MCP client sends it. */
const Request = Schema.Struct({
	id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
	method: Schema.String,
	params: Schema.optionalKey(Schema.Struct({ name: Schema.optionalKey(Schema.String), arguments: Schema.optionalKey(Schema.Unknown) })),
});

type Request = typeof Request.Type;

type Handler = (director: Director, request: Request) => ToolResult | Promise<ToolResult>;

/** A handler of the tool's arguments, decoded by `schema`; arguments that do not fit are answered with why. */
const decoded =
	<S extends Schema.Codec<unknown, unknown>>(schema: S, handle: (director: Director, args: S["Type"]) => ToolResult | Promise<ToolResult>): Handler =>
	(director, request) =>
		Result.match(Schema.decodeUnknownResult(schema)(request.params?.arguments ?? {}), {
			onSuccess: (args) => handle(director, args),
			onFailure: (error) => failed(`bad arguments: ${error.message}`),
		});

interface Property {
	readonly type: "string" | "number";
	readonly description: string;
}

const string = (description: string): Property => ({ type: "string", description });

const number = (description: string): Property => ({ type: "number", description });

interface InputSchema {
	readonly type: "object";
	readonly properties: Readonly<Record<string, Property>>;
	readonly required: ReadonlyArray<string>;
	readonly additionalProperties: false;
}

const schemaOf = (properties: Readonly<Record<string, Property>>, required: ReadonlyArray<string>): InputSchema => ({ type: "object", properties, required, additionalProperties: false });

interface Tool {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: InputSchema;
	readonly handle: Handler;
}

/** The tools, as `tools/list` gives them, each with its handler. */
export const TOOLS: ReadonlyArray<Tool> = [
	{
		name: "start_team_run",
		description:
			"Starts a team run: the swarm's players join the server and play `objective` together, each its own agent. One run at a time; it ends at `seconds`, when stopped, or when the advancement, if given, is reached by a player. The world is kept for the next run.",
		inputSchema: schemaOf(
			{
				objective: string("What the team is to do, in plain words, as the players will read it."),
				seconds: number("How long the run may last; at most the director's configured cap."),
				advancement: string("Optional: an advancement that ends the run as done when a player has it, as minecraft:story/smelt_iron."),
			},
			["objective"],
		),
		handle: decoded(StartArgs, (director, args) => director.start(args.objective, args.seconds, args.advancement)),
	},
	{
		name: "stop_team_run",
		description: "Stops the run that is going, as Ctrl-C does: the score so far is kept and the world saved.",
		inputSchema: schemaOf({}, []),
		handle: decoded(NoArgs, (director) => director.stop()),
	},
	{
		name: "team_status",
		description:
			"The current or last team run: whether it is going, its objective and score, and a line per player (position x y z, the numbers the players' own coordinates show, when the run gives positions; health, food, deaths, inventory) with what its agent did last.",
		inputSchema: schemaOf({}, []),
		handle: decoded(NoArgs, (director) => director.status()),
	},
	{
		name: "check_in",
		description: "What happened since the last check_in (new chat, deaths, milestones, the run's end), then team_status. Call it on each scheduled check.",
		inputSchema: schemaOf({}, []),
		handle: decoded(NoArgs, (director) => director.checkIn()),
	},
	{
		name: "screen",
		description: "A player's own client screen, the newest (about a second old), as an image, and the path of an image file to attach to a post.",
		inputSchema: schemaOf({ player: string("The player's name, from the roster.") }, ["player"]),
		handle: decoded(PlayerArgs, (director, { player }) => director.screen(player)),
	},
	{
		name: "read_chat",
		description: "The team's chat: every line players said in the game's chat, and what you said, numbered. `since` skips up to that number.",
		inputSchema: schemaOf({ since: number("Show lines after this number."), limit: number("At most this many, the newest (default 40).") }, []),
		handle: decoded(ReadChatArgs, (director, { since, limit }) => director.readChat(since ?? 0, limit ?? 40)),
	},
	{
		name: "say",
		description: `Says text in the game's chat as <${DIRECTOR}>, to every player; it reaches each one as a server message at their next step. Up to 1000 characters.`,
		inputSchema: schemaOf({ text: string("What to say.") }, ["text"]),
		handle: decoded(SayArgs, (director, args) => director.say(args.text)),
	},
	{
		name: "list_team_files",
		description: "Every file in the team's shared folder, /team, which every player reads and writes.",
		inputSchema: schemaOf({}, []),
		handle: decoded(NoArgs, (director) => director.listTeamFiles()),
	},
	{
		name: "read_team_file",
		description: "A file of /team, as text.",
		inputSchema: schemaOf({ path: string("Its path in /team, as plans/base.md or /team/plans/base.md.") }, ["path"]),
		handle: decoded(PathArgs, (director, { path }) => director.readTeamFile(path)),
	},
	{
		name: "write_team_file",
		description: "Writes a file of /team, replacing it: plans and notes, or a TypeScript program in /team/tools that players run with `bun run /team/tools/NAME.ts`.",
		inputSchema: schemaOf({ path: string("Its path in /team."), text: string("The whole file.") }, ["path", "text"]),
		handle: decoded(WriteArgs, (director, args) => director.writeTeamFile(args.path, args.text)),
	},
	{
		name: "past_runs",
		description: "The runs this director started, newest first, with their objectives and final scores.",
		inputSchema: schemaOf({ limit: number("At most this many (default 10).") }, []),
		handle: decoded(LimitArgs, (director, { limit }) => director.pastRuns(limit ?? 10)),
	},
];

type RpcId = string | number | null;

interface Initialized {
	readonly protocolVersion: string;
	readonly capabilities: { readonly tools: Readonly<Record<string, never>> };
	readonly serverInfo: { readonly name: string; readonly version: string };
}

interface Listed {
	readonly tools: ReadonlyArray<Omit<Tool, "handle">>;
}

type Reply =
	| { readonly jsonrpc: "2.0"; readonly id: RpcId; readonly result: Initialized | Listed | ToolResult | Readonly<Record<string, never>> }
	| { readonly jsonrpc: "2.0"; readonly id: RpcId; readonly error: { readonly code: number; readonly message: string } };

const errorReply = (id: RpcId, code: number, message: string): Reply => ({ jsonrpc: "2.0", id, error: { code, message } });

/** The answer to one line from the client, or none for a notification. */
export const answer = async (director: Director, line: string): Promise<Reply | undefined> => {
	const decodedRequest = Schema.decodeUnknownResult(Schema.fromJsonString(Request))(line);

	if (Result.isFailure(decodedRequest)) return errorReply(null, -32700, "not a JSON-RPC request");
	const request = decodedRequest.success;
	const id = request.id;

	if (id === undefined) return undefined;

	if (request.method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "lamo-director", version: "1" } } };

	if (request.method === "ping") return { jsonrpc: "2.0", id, result: {} };

	if (request.method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } };

	if (request.method !== "tools/call") return errorReply(id, -32601, `no method ${request.method}`);
	const tool = TOOLS.find((each) => each.name === request.params?.name);

	if (tool === undefined) return errorReply(id, -32602, `no tool ${request.params?.name ?? "named"}`);

	const result = await Promise.resolve()
		.then(() => tool.handle(director, request))
		.catch((error) => failed(String(error)));

	return { jsonrpc: "2.0", id, result };
};

if (import.meta.main) {
	const at = process.argv.indexOf("--state");
	const state = at === -1 ? undefined : process.argv[at + 1];

	if (state === undefined) {
		console.error("usage: bun liveeval/src/director-mcp.ts --state DIR (DIR/director.json is the config)");
		process.exit(2);
	}

	const director = new Director(resolve(state));

	for await (const line of console) {
		if (line.trim() === "") continue;
		const reply = await answer(director, line);

		if (reply !== undefined) process.stdout.write(`${JSON.stringify(reply)}\n`);
	}
}
