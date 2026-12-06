import { Schema } from "effect";

/** Every JSON body the server answers with: encoded by the server, decoded by the page. Times are milliseconds since the epoch, durations seconds. */

const Ms = Schema.Number;

const Text = Schema.NullOr(Schema.String);

export const FrameSize = Schema.Struct({ width: Schema.Int, height: Schema.Int });

/** Where a run stands in a continued run: its number (1 for the first continuation), the first segment's run id and the run before it. */
export const Segment = Schema.Struct({ index: Schema.Int, first: Schema.String, previous: Schema.String });

export type Segment = typeof Segment.Type;

export const RunSummary = Schema.Struct({
	id: Schema.String,
	startedAt: Ms,
	status: Schema.String,
	task: Text,
	objective: Text,
	set: Text,
	frameSize: Schema.NullOr(FrameSize),
	done: Schema.NullOr(Schema.Boolean),
	timeToDoneS: Schema.NullOr(Schema.Number),
	end: Text,
	segment: Schema.NullOr(Segment),
});

export type RunSummary = typeof RunSummary.Type;

export const Sample = Schema.Struct({ at: Ms, x: Schema.Number, y: Schema.Number, z: Schema.Number });

/** The player's feet every `sampleS` seconds of server time, and when it died. */
export const Track = Schema.Struct({ sampleS: Schema.Number, samples: Schema.Array(Sample), deaths: Schema.Array(Ms) });

export type Track = typeof Track.Type;

export const Milestone = Schema.Struct({ name: Schema.String, at: Ms });

/** The evaluator's result: privileged, never shown to the agent. */
export const Evaluator = Schema.Struct({
	task: Schema.String,
	set: Text,
	end: Schema.String,
	done: Schema.Boolean,
	timeToDoneS: Schema.NullOr(Schema.Number),
	runS: Schema.Number,
	pausedS: Schema.Number,
	deaths: Schema.NullOr(Schema.Int),
	leftRegionS: Schema.NullOr(Schema.Number),
	milestones: Schema.Array(Milestone),
	region: Schema.NullOr(Schema.Array(Schema.Int)),
	track: Schema.NullOr(Track),
});

export type Evaluator = typeof Evaluator.Type;

/** What the runtime put into the conversation as a user-role message: the start of the run, chat, a bash command's end, a death, the end of the run. */
export const EventMoment = Schema.Struct({ kind: Schema.Literal("event"), at: Ms, text: Schema.String });

export const WordsMoment = Schema.Struct({ kind: Schema.Literal("words"), at: Ms, text: Schema.String, thinking: Schema.String });

/** A tool call joined to its result. A call made inside `parallel` names that call (`batch`) and its place in it (`index`); a `bash` call names the command it started (`bash`). */
export const ToolMoment = Schema.Struct({
	kind: Schema.Literal("tool"),
	id: Schema.String,
	at: Ms,
	end: Ms,
	name: Schema.String,
	args: Schema.Json,
	ok: Schema.Boolean,
	result: Schema.String,
	batch: Schema.optionalKey(Schema.String),
	index: Schema.optionalKey(Schema.Int),
	bash: Schema.optionalKey(Schema.Int),
});

export type ToolMoment = typeof ToolMoment.Type;

/** An image the agent's model was shown: in a tool call's result (`call`), or sent with a model call from code (no `call`). */
export const LookMoment = Schema.Struct({ kind: Schema.Literal("look"), at: Ms, image: Schema.String, via: Schema.String, label: Schema.String, call: Text });

export const LlmMoment = Schema.Struct({
	kind: Schema.Literal("llm"),
	at: Ms,
	end: Ms,
	name: Schema.String,
	alias: Text,
	status: Schema.String,
	/** Null when unknown: the call's model had no price. */
	cost: Schema.NullOr(Schema.Number),
	tokens: Schema.Json,
	prompt: Text,
	answer: Text,
	images: Schema.Array(Schema.String),
});

/** A bash command: `end` is null while it runs; `output` is its whole log once the run saved its workspace, `tail` the end its record keeps. */
export const BashMoment = Schema.Struct({
	kind: Schema.Literal("bash"),
	at: Ms,
	end: Schema.NullOr(Ms),
	id: Schema.Int,
	command: Schema.String,
	mode: Schema.String,
	span: Schema.String,
	status: Text,
	tail: Text,
	output: Text,
});

/** A connection to the broker from the sandbox, open while `end` is null; `bash` is the command whose span it claimed. */
export const ExecutionMoment = Schema.Struct({
	kind: Schema.Literal("execution"),
	at: Ms,
	end: Schema.NullOr(Ms),
	execution: Schema.String,
	program: Text,
	source: Text,
	claimedParent: Text,
	bash: Schema.NullOr(Schema.Int),
	spendUsd: Schema.NullOr(Schema.Number),
});

/** A frame the broker observed; the model saw it only if a look names the same image. */
export const FrameMoment = Schema.Struct({ kind: Schema.Literal("frame"), at: Ms, image: Schema.String });

/** A frame of the client's own screen the evaluator recorded. Privileged: the agent never saw it. */
export const ClientMoment = Schema.Struct({ kind: Schema.Literal("client"), at: Ms, image: Schema.String });

/** A reply of the main conversation, a fork or a subagent; `task` is the subagent's task id. `playedMs`: how much of the segment's play time had passed when the turn ended, rate-limit pauses left out; null in a run from before it was recorded. */
export const TurnMoment = Schema.Struct({
	kind: Schema.Literal("turn"),
	at: Ms,
	end: Ms,
	model: Text,
	tokens: Schema.Json,
	/** Null when unknown: the turn's model had no price. */
	cost: Schema.NullOr(Schema.Number),
	playedMs: Schema.NullOr(Schema.Number),
	error: Schema.Json,
	task: Text,
});

/** A summary request of the main conversation's compaction: spends tokens like a turn, but is not one. */
export const CompactionMoment = Schema.Struct({ ...TurnMoment.fields, kind: Schema.Literal("compaction") });

export const LogMoment = Schema.Struct({ kind: Schema.Literal("log"), at: Ms, execution: Text, event: Schema.String, level: Schema.String, fields: Schema.Json });

export const Moment = Schema.Union([EventMoment, WordsMoment, ToolMoment, LookMoment, LlmMoment, BashMoment, ExecutionMoment, FrameMoment, ClientMoment, TurnMoment, CompactionMoment, LogMoment]);

export type Moment = typeof Moment.Type;

/** Per latency stage with samples, its nearest-rank percentiles over the run, in milliseconds (`fps` in frames per second; `docs/LOGS.md`, "Latency"). */
export const Latency = Schema.Record(Schema.String, Schema.Struct({ count: Schema.Int, p50: Schema.Number, p90: Schema.Number, p99: Schema.Number }));

const Level = Schema.NullOr(Schema.Number);

/** One of the evaluator's resource samples (docs/LOGS.md, "Resources"): CPU in cores, `busy` the host's share of CPUs not idle, `load` its 1-minute load per CPU, `tickMs` the server's tick p99 of a 5 s window. */
export const ResourcePoint = Schema.Struct({
	at: Ms,
	client: Level,
	server: Level,
	busy: Schema.Number,
	load: Schema.Number,
	fps: Level,
	loopFps: Level,
	loopMsMax: Level,
	tickMs: Level,
});

export type ResourcePoint = typeof ResourcePoint.Type;

/** A run: what it was, the evaluator's score if it scored it, its latency, the evaluator's resource samples, and everything that happened, sorted by `at`. */
export const Run = Schema.Struct({
	id: Schema.String,
	startedAt: Ms,
	endedAt: Schema.NullOr(Ms),
	status: Schema.String,
	objective: Text,
	model: Text,
	set: Text,
	frameSize: Schema.NullOr(FrameSize),
	segment: Schema.NullOr(Segment),
	nextSegment: Text,
	evaluator: Schema.NullOr(Evaluator),
	latency: Latency,
	resources: Schema.Array(ResourcePoint),
	moments: Schema.Array(Moment),
});

export type Run = typeof Run.Type;

/** `dwellS`: seconds the player's feet were in the column, summed over the runs; `visits`: times it came into it from another column. */
export const Cell = Schema.Struct({ x: Schema.Int, z: Schema.Int, dwellS: Schema.Number, visits: Schema.Int });

export type Cell = typeof Cell.Type;

/** An arena region as the evaluator gives it: x0, y0, z0, x1, y1, z1, corners inclusive. */
export const Region = Schema.Tuple([Schema.Int, Schema.Int, Schema.Int, Schema.Int, Schema.Int, Schema.Int]);

export type Region = typeof Region.Type;

/** Where a run played: the arena in the set's main world, rebuilt for each run; a template (a bench task's, or a free-play world's) put back into the set's task world; or a world its records do not name. */
export const World = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("arena") }),
	Schema.Struct({ kind: Schema.Literal("template"), name: Schema.String, seed: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("unrecorded") }),
]);

export type World = typeof World.Type;

/** A world runs were recorded in: `key` names it in a URL, `newest` is its newest run on each set. */
export const HeatWorld = Schema.Struct({ key: Schema.String, world: World, runs: Schema.Int, newest: Schema.Record(Schema.String, Schema.String) });

export type HeatWorld = typeof HeatWorld.Type;

/** A run the evaluator recorded positions for, with its world, what the heatmap filters on, how it ended, its own cells and its path. `replay`: the viewer has its records. */
export const HeatRun = Schema.Struct({
	id: Schema.String,
	world: World,
	task: Text,
	scene: Schema.String,
	agent: Schema.String,
	label: Text,
	set: Schema.String,
	frame: Text,
	date: Schema.String,
	region: Schema.NullOr(Region),
	end: Text,
	done: Schema.Boolean,
	timeToDoneS: Schema.NullOr(Schema.Number),
	runS: Schema.NullOr(Schema.Number),
	replay: Schema.Boolean,
	sampleS: Schema.Number,
	cells: Schema.Array(Cell),
	path: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
});

export const HeatFacets = ["task", "scene", "agent", "frame"] as const;

export type HeatRun = typeof HeatRun.Type;

/** The runs of one world (`world`, a `HeatWorld`'s key; null when there are none), with every world and the facets of the chosen one. */
export const Heatmap = Schema.Struct({
	worlds: Schema.Array(HeatWorld),
	world: Text,
	runs: Schema.Array(HeatRun),
	options: Schema.Struct({ task: Schema.Array(Schema.String), scene: Schema.Array(Schema.String), agent: Schema.Array(Schema.String), frame: Schema.Array(Schema.String) }),
});

export type Heatmap = typeof Heatmap.Type;

export const Verdict = Schema.Literals(["fixed", "rejected", "not-a-bug", "waiting"]);

/** A line of the decision log; the latest line for a report is its decision. */
export const Decision = Schema.Struct({ report: Schema.String, decision: Verdict, reason: Schema.String, evidence: Schema.String, commit: Text, at: Schema.String });

export type Decision = typeof Decision.Type;

export const Papercut = Schema.Struct({
	id: Schema.String,
	run: Schema.String,
	at: Ms,
	offsetS: Schema.Number,
	summary: Schema.String,
	expected: Schema.String,
	happened: Schema.String,
	reproduce: Text,
	decision: Schema.NullOr(Decision),
});

export type Papercut = typeof Papercut.Type;

export const Papercuts = Schema.Array(Papercut);

/** `state` is `on`, `off` (no endpoint, or `--no-summaries`) or `capped` (the run's tokens reached `capTokens`). While `on`, `stories` are all the story windows or, until the model has answered them all, those last given; `storyProgress` counts the answered windows. */
export const Summaries = Schema.Struct({
	state: Schema.Literals(["on", "off", "capped"]),
	model: Schema.String,
	spend: Schema.Struct({ calls: Schema.Int, inputTokens: Schema.Int, outputTokens: Schema.Int }),
	capTokens: Schema.Int,
	pending: Schema.Int,
	error: Text,
	calls: Schema.Array(Schema.Struct({ call: Schema.String, text: Schema.String })),
	stories: Schema.Array(Schema.Struct({ start: Ms, end: Ms, text: Schema.String })),
	storyProgress: Schema.Struct({ answered: Schema.Int, total: Schema.Int }),
});

export type Summaries = typeof Summaries.Type;

export const SetNames = Schema.Array(Schema.String);

export const RunSummaries = Schema.Array(RunSummary);

/** A face's direction, in the game's names: down -y, up +y, north -z, south +z, west -x, east +x. */
export const DIRECTIONS = ["down", "up", "north", "south", "west", "east"] as const;

export const Direction = Schema.Literals(DIRECTIONS);

export type Direction = typeof Direction.Type;

/**
 * A face of a block, as the game's block models draw it, turned as its blockstate says: the corners in blocks from the block's corner (x, y, z four times), their place on the
 * texture from 0 to 1 (u, v four times), the texture (an index into the scene's textures), the side whose neighbour hides it, how much light it gets, and whether the block's tint colours it.
 */
export const Quad = Schema.Struct({
	corners: Schema.Array(Schema.Number),
	uv: Schema.Array(Schema.Number),
	texture: Schema.Int,
	cull: Schema.NullOr(Direction),
	light: Schema.Number,
	tint: Schema.Boolean,
});

export type Quad = typeof Quad.Type;

/** How a block state is drawn: its faces, the colour of its tinted faces (grass, leaves, water) as 0xRRGGBB, and whether it is see-through like water and glass. */
export const BlockModel = Schema.Struct({ state: Schema.String, quads: Schema.Array(Quad), tint: Schema.Int, translucent: Schema.Boolean });

export type BlockModel = typeof BlockModel.Type;

/** A player of the scene, its own run, and its path and deaths on the run's clock. */
export const ScenePlayer = Schema.Struct({ name: Schema.String, run: Schema.String, track: Track });

export type ScenePlayer = typeof ScenePlayer.Type;

/** A block a player broke or placed, from the server telemetry; a placed block has its model. */
export const BlockChange = Schema.Struct({ at: Ms, player: Schema.String, x: Schema.Int, y: Schema.Int, z: Schema.Int, placed: Schema.NullOr(Schema.Int) });

export type BlockChange = typeof BlockChange.Type;

/**
 * The world round a run's players, for the 3D view: privileged, never shown to the agent. `blocks` is base64 of little-endian 16-bit integers, five a block: x and z less `origin`,
 * y, the block's model, and the sides its neighbours leave open (a bit each, in `DIRECTIONS` order). `textures` are the PNGs from the game's client jar, base64. `source` says which
 * world folders the terrain came from; `missing` counts the chunks near the players none of them had.
 */
export const Scene = Schema.Struct({
	run: Schema.String,
	players: Schema.Array(ScenePlayer),
	changes: Schema.Array(BlockChange),
	source: Schema.Array(Schema.String),
	chunks: Schema.Int,
	missing: Schema.Int,
	origin: Schema.Tuple([Schema.Int, Schema.Int]),
	models: Schema.Array(BlockModel),
	textures: Schema.Array(Schema.Struct({ name: Schema.String, png: Schema.String })),
	blocks: Schema.String,
});

export type Scene = typeof Scene.Type;

/** The recording player's GUI from the run's replay (`@lamo/tools/gui-state`): privileged, never shown to the agent. */
export { GuiTimeline } from "@lamo/tools/gui-state";
