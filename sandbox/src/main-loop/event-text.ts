import type { GameEvent, HurtCause } from "../../../mcsdk/src/public-events.ts";
import { delayText } from "../../../mcsdk/src/heartbeat.ts";
import { type EndedBash, endedText } from "../bash.ts";
import type { HeartbeatFired } from "../heartbeats.ts";
import { type NoteDelivery, notesText } from "../notes.ts";
import type { Death } from "../respawn.ts";
import { compactNudge, runContinued, runStarted, stopNudge } from "./prompts.ts";
import type { TaskEnd } from "./subagents.ts";

/**
 * What reaches the main conversation as an event: the start of the run or its continuation after a stop (`why` it stopped, and the earlier conversation as `carriedTranscript` gave it), a chat message from the game, the notes of programs that waited together (`event` the newest), a heartbeat that fired, the end of a bash command that answered `running`, a restart of the sandbox environment, a death,
 * nudge number `nudge` at a stop of the run (`openStops`), with `leftMs` of the run's time left, or, in a run whose compaction is `shelley`, compaction nudge number `nudge` at `tokens` of context.
 */
export type MainLoopEvent =
	| { kind: "run-started"; objective: string; seconds: number }
	| { kind: "run-continued"; objective: string; leftSeconds: number; why: string; transcript: string }
	| { kind: "nudge"; nudge: number; leftMs: number }
	| { kind: "chat"; event: Extract<GameEvent, { kind: "chat" }> }
	| { kind: "server"; event: Extract<GameEvent, { kind: "server" }> }
	| { kind: "note"; event: Extract<GameEvent, { kind: "note" }>; delivery: NoteDelivery }
	| { kind: "heartbeat"; beat: HeartbeatFired }
	| { kind: "whisper"; event: Extract<GameEvent, { kind: "whisper" }> }
	| { kind: "hurt"; event: Extract<GameEvent, { kind: "hurt" }> }
	| { kind: "disconnected"; event: Extract<GameEvent, { kind: "disconnected" }> }
	| { kind: "reconnected"; event: Extract<GameEvent, { kind: "reconnected" }> }
	| { kind: "bash-ended"; record: EndedBash; left: readonly number[] }
	| { kind: "env-restarted"; restart: number }
	| { kind: "death"; death: Death; line: string }
	| { kind: "context"; tokens: number; nudge: number }
	| { kind: "task-ended"; task: string; description: string; turn: number; end: TaskEnd };

/** What the task tool answers, and the message a background task's end sends, as opencode's task tool writes them. */
export const taskText = (id: string, state: "running" | TaskEnd["state"], text: string, summary?: string): string =>
	[
		`<task id="${id}" state="${state}">`,
		...(summary === undefined ? [] : [`<summary>${summary}</summary>`]),
		state === "error" ? "<task_error>" : "<task_result>",
		text,
		state === "error" ? "</task_error>" : "</task_result>",
		"</task>",
	].join("\n");

type EventKind = MainLoopEvent["kind"];

type EventOf = { [K in EventKind]: Extract<MainLoopEvent, { kind: K }> };

/** What a hit was, in words, where no frame showed what hit: a frame may not have been looked at, so the words do not say that it was out of view. */
const HURT_WORDS: Readonly<Record<HurtCause, string>> = {
	melee: "melee, attacker unknown",
	projectile: "projectile, attacker unknown",
	explosion: "explosion",
	fall: "fall damage",
	fire: "fire",
	lava: "lava",
	drowning: "drowning",
	starvation: "starvation",
	suffocation: "suffocation",
	thorns: "thorns",
	magic: "magic",
	lightning: "lightning",
	freezing: "freezing",
	void: "the void",
	falling_block: "a falling block",
	other: "damage",
};

/** A hit as the conversation is told it: `Hurt 3: zombie, 2 blocks left`, `Hurt 4: fall damage`. The attacker is there only when a frame showed it. */
export const hurtText = ({ cause, amount, attacker }: Extract<GameEvent, { kind: "hurt" }>): string => {
	const what =
		attacker === undefined ? HURT_WORDS[cause] : `${attacker.kind}${attacker.blocks === undefined ? "" : `, ${attacker.blocks} ${attacker.blocks === 1 ? "block" : "blocks"}`} ${attacker.side}`;

	return `Hurt ${amount}: ${what}.`;
};

/** A death as the conversation is told it: the game's death line (`deathLines`), what became of the respawn press, and the frame kept of the death screen, if one was (none in a run with frames off). */
const deathText = ({ frame, respawn }: Death, line: string): string => {
	const pressed = respawn.ok ? "The runtime pressed respawn." : `The runtime's respawn press failed: ${respawn.error.kind}.`;

	return frame === null ? `${line}. ${pressed}` : `${line}. ${pressed} The death screen is frame ${frame}.`;
};

/** `Heartbeat h1: NOTE`, `Heartbeat h2 (every 5m): NOTE`, or `Heartbeat h1.` with no note. */
const heartbeatText = ({ id, everyMs, note }: HeartbeatFired): string => `Heartbeat ${id}${everyMs === null ? "" : ` (every ${delayText(everyMs)})`}${note === null ? "." : `: ${note}`}`;

const ranS = ({ startedAt, end }: EndedBash): string => ((Date.parse(end.at) - Date.parse(startedAt)) / 1000).toFixed(1);

/** What each kind of event says, given the `facts` a nudge tells, and when it happened: null for an event that carries no time of its own, which happened as it is put in. */
type EventTexts = { readonly [K in EventKind]: (event: EventOf[K], facts: readonly string[]) => readonly [at: string | null, text: string] };

const TEXTS: EventTexts = {
	"run-started": (event) => [null, runStarted(event.objective, event.seconds)],
	"run-continued": (event) => [null, runContinued(event.objective, event.leftSeconds, event.why, event.transcript)],
	chat: ({ event }) => [event.time, `Chat from ${event.sender}: ${event.text}`],
	server: ({ event }) => [event.time, `Server message: ${event.text}`],
	note: ({ event, delivery }) => [event.time, notesText(delivery)],
	heartbeat: ({ beat }) => [beat.time, heartbeatText(beat)],
	whisper: ({ event }) => [event.time, `Whisper from ${event.from}: ${event.text}`],
	hurt: ({ event }) => [event.time, hurtText(event)],
	disconnected: ({ event }) => [event.time, `Disconnected from the server: ${event.reason}. ${event.rejoining ? "The game client is trying to rejoin." : "The game client will not rejoin."}`],
	reconnected: ({ event }) => [event.time, `Back on the server after ${event.attempts} ${event.attempts === 1 ? "try" : "tries"}. The player is where the server put it.`],
	"bash-ended": ({ record, left }) => [record.end.at, `bash ${record.id} ended: ran ${ranS(record)} s, ${endedText(record, left)}`],
	"env-restarted": () => [null, "The sandbox environment had ended, and a fresh one started: every process that ran in it was killed. /work is kept."],
	death: ({ death, line }) => [death.at, deathText(death, line)],
	nudge: (event, facts) => [null, stopNudge(event.leftMs, facts)],
	context: (event) => [null, compactNudge(event.tokens)],
	"task-ended": ({ task, description, end }) => [null, taskText(task, end.state, end.text, `Background task ${end.state === "completed" ? "completed" : "failed"}: ${description}`)],
};

const textOf = <K extends EventKind>(event: EventOf[K], facts: readonly string[]): readonly [at: string | null, text: string] => TEXTS[event.kind](event, facts);

/** An event's text, with the time it happened in front, given `playedMs` played by then; an event that carries no time of its own happened as it is put in. */
export const eventText = (event: MainLoopEvent, playedMs: (agoMs: number) => number, facts: readonly string[] = []): string => {
	const nowMs = Date.now();
	const [time, text] = textOf(event, facts);
	const at = time ?? new Date(nowMs).toISOString();

	return timed(at, playedMs(Math.max(0, nowMs - Date.parse(at))), text);
};

const twoDigits = (n: number): string => String(n).padStart(2, "0");

/** A message with the time it happened in front, in UTC and in play time elapsed: `[17:36:08 UTC, 1:48:30 elapsed] lamo_b drowned. ...`. */
export const timed = (at: string, playedMs: number, text: string): string => `[${stamp(at, playedMs)}] ${text}`;

/** A play time as the messages say it, in whole seconds: `1:48:30`. */
export const playClock = (ms: number): string => {
	const seconds = Math.floor(ms / 1000);

	return `${Math.floor(seconds / 3600)}:${twoDigits(Math.floor((seconds % 3600) / 60))}:${twoDigits(seconds % 60)}`;
};

/** A time as the messages say it: `17:36:08 UTC, 1:48:30 elapsed`. */
export const stamp = (at: string, playedMs: number): string => `${at.slice(11, 19)} UTC, ${playClock(playedMs)} elapsed`;

/**
 * The run's time as a compaction summary says it, on the clock of the messages' stamps: `written at 1:11:45 elapsed; the run ends at 2:00:00 elapsed`. The summary comes before
 * messages older than itself, so a time left would be counted from the wrong moment.
 */
export const summaryTime = (playedMs: number, leftMs: number): string =>
	`written at ${playClock(playedMs)} elapsed; the run ends at ${playClock(Math.ceil(Math.round(playedMs + Math.max(0, leftMs)) / 1000) * 1000)} elapsed`;

type EventIds = { readonly [K in EventKind]: (event: EventOf[K]) => string };

const REQUEST_IDS: EventIds = {
	"run-started": () => "run-started",
	"run-continued": () => "run-continued",
	chat: ({ event }) => `chat-${event.seq}`,
	server: ({ event }) => `server-${event.seq}`,
	note: ({ event }) => `note-${event.seq}`,
	heartbeat: ({ beat }) => `heartbeat-${beat.id}-${beat.count}`,
	whisper: ({ event }) => `whisper-${event.seq}`,
	hurt: ({ event }) => `hurt-${event.seq}`,
	disconnected: ({ event }) => `disconnected-${event.seq}`,
	reconnected: ({ event }) => `reconnected-${event.seq}`,
	"bash-ended": ({ record }) => `bash-${record.id}`,
	"env-restarted": ({ restart }) => `env-restarted-${restart}`,
	death: ({ death }) => `death-${death.seq}`,
	nudge: ({ nudge }) => `nudge-${nudge}`,
	context: ({ nudge }) => `context-${nudge}`,
	"task-ended": ({ task, turn }) => `${task}-ended-${turn}`,
};

/** One id per event, so an event submitted twice goes into the conversation once. */
export const requestIdOf = <K extends EventKind>(event: EventOf[K]): string => REQUEST_IDS[event.kind](event);
