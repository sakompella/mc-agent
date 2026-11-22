import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Rcon } from "@lamo/tools/rcon";
import { Effect, Predicate, Result } from "effect";
import { parseSnbt } from "./player-state.ts";
import { deathCount, type Position, readPosition } from "./replies.ts";
import { CLIENT_FRAMES_DIR } from "./run-files.ts";
import { memberRunId, TEAM_FILES } from "./team.ts";

/**
 * The director's reads and writes of a team run (ADR-0049): the roster, the team's chat, the shared folder, the score, each player's state and newest client screen.
 * The director is not a player: it reads the server and the run's files, as the evaluator does, and reaches the players only by the game's chat, as a server message.
 */

/** What `attempt` answers, or `fallback` when it throws. */
export const tryOr = <A, B>(attempt: () => A, fallback: B): A | B => Result.getOrElse(Result.try(attempt), () => fallback);

/** The director's name in the roster and in the chat log; no player can have it, since a player name has no letters but its own set's. */
export const DIRECTOR = "director";

/** One line of the team's chat log, numbered from 1 in the order written. */
export interface ChatLine {
	readonly n: number;
	readonly time: string;
	readonly from: string;
	readonly text: string;
}

/** The chat log's lines, numbered; a line that is not a chat line is skipped but keeps its number. */
export const parseChat = (text: string): ReadonlyArray<ChatLine> =>
	text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.flatMap((line, index) => {
			const parsed = Result.try(() => JSON.parse(line));

			if (Result.isFailure(parsed)) return [];
			const { time, from, text: body } = parsed.success;

			return [time, from, body].every(Predicate.isString) ? [{ n: index + 1, time, from, text: body }] : [];
		});

/** The longest text one `tellraw` of the director's carries; a longer text is said in several. */
export const SAY_CHARS = 256;

/** The longest text the director says at once. */
export const MAX_SAY_CHARS = 1000;

/**
 * What the director says, as the server commands that say it to every player, as `<director> TEXT` in chat (a server message to the players, one `tellraw` per
 * `SAY_CHARS`, cut at spaces where it can), and its line for the chat log; or why it cannot be said.
 */
export const directorSay = (text: string, time: string): Result.Result<{ commands: ReadonlyArray<string>; line: string }, string> => {
	const said = text.replace(/\s+/g, " ").trim();

	if (said === "" || said.length > MAX_SAY_CHARS) return Result.fail(`say 1 to ${MAX_SAY_CHARS} characters`);
	const parts: string[] = [];
	let rest = said;

	while (rest.length > 0) {
		const space = rest.length <= SAY_CHARS ? rest.length : rest.lastIndexOf(" ", SAY_CHARS);
		const end = space > 0 ? space : SAY_CHARS;

		parts.push(rest.slice(0, end));
		rest = rest.slice(end).trimStart();
	}

	return Result.succeed({
		commands: parts.map((part) => `tellraw @a ${JSON.stringify({ text: `<${DIRECTOR}> ${part}` })}`),
		line: `${JSON.stringify({ time, from: DIRECTOR, text: said })}\n`,
	});
};

/** `path` below the team's shared folder `shared`, or none when it leaves the folder. */
export const sharedPath = (shared: string, path: string): string | undefined => {
	const target = resolve(shared, path.replace(/^\/team\/?/, ""));
	const inside = relative(shared, target);

	return inside.startsWith("..") || resolve(shared, inside) !== target ? undefined : target;
};

/** Every file below `dir` with its size, paths relative to it, in path order. */
export const listFiles = (dir: string): ReadonlyArray<{ readonly path: string; readonly bytes: number }> =>
	readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => {
			const full = join(entry.parentPath, entry.name);

			return { path: relative(dir, full), bytes: statSync(full).size };
		})
		.toSorted((left, right) => left.path.localeCompare(right.path));

/** The newest client screen of `player` in team run `teamRunId` below `runsDir`: its file and capture time, or none before the first. */
export const newestScreen = (runsDir: string, teamRunId: string, player: string): { readonly file: string; readonly at: number } | undefined => {
	const dir = join(runsDir, memberRunId(teamRunId, player), CLIENT_FRAMES_DIR);
	const names = tryOr(() => readdirSync(dir), []);
	const newest = names.filter((name) => /^\d+\.jpg$/.test(name)).toSorted((left, right) => Number.parseInt(right, 10) - Number.parseInt(left, 10))[0];

	return newest === undefined ? undefined : { file: join(dir, newest), at: Number.parseInt(newest, 10) };
};

/** Item counts by game id, without `minecraft:`, from the server's `Inventory` SNBT, most first. */
export const inventoryCounts = (snbt: string): ReadonlyArray<readonly [string, number]> => {
	const parsed = tryOr(() => parseSnbt(snbt), undefined);
	const counts = new Map<string, number>();

	if (parsed?.kind !== "list") return [];

	for (const stack of parsed.items) {
		if (stack.kind !== "compound") continue;

		const scalar = (key: string): string => {
			const entry = stack.entries.find((each) => each.key === key)?.value;

			return entry?.kind === "scalar" ? entry.text.replace(/^"(.*)"$/, "$1") : "";
		};

		const id = scalar("id").replace(/^minecraft:/, "");

		if (id !== "") counts.set(id, (counts.get(id) ?? 0) + (Number.parseInt(scalar("count"), 10) || 1));
	}

	return [...counts].toSorted((left, right) => right[1] - left[1]);
};

/** What the server says of one player now. `position` is the server's, which the players' own `coordinates` read gives within a block or so in a task world, whose clients count from the world spawn near 0 0 (mod `Position`). */
export interface PlayerNow {
	readonly name: string;
	readonly online: boolean;
	readonly position: Position | null;
	readonly dimension: string | null;
	readonly health: number | null;
	readonly food: number | null;
	readonly deaths: number;
	readonly inventory: ReadonlyArray<readonly [string, number]>;
}

/** A player the server does not know of now. */
export const offline = (name: string, deaths: number): PlayerNow => ({ name, online: false, position: null, dimension: null, health: null, food: null, deaths, inventory: [] });

const ask = (command: string) => Rcon.use((rcon) => rcon.command(command));

const NUMBER = /(-?\d+(?:\.\d+)?)[a-z]?\s*$/i;

const numberOf = (reply: string): number | null => {
	const found = NUMBER.exec(reply.trim());

	return found?.[1] === undefined ? null : Number(found[1]);
};

const tenth = (value: number): number => Math.round(value * 10) / 10;

/** What the server says of `player` now, its position only when the run gives its players `coordinates`. */
export const readPlayer = (player: string, coordinates: boolean) =>
	Effect.gen(function* () {
		const deaths = yield* deathCount(player).pipe(Effect.orElseSucceed(() => 0));
		const feet = yield* Effect.result(readPosition(player));

		if (Result.isFailure(feet)) return offline(player, deaths);
		const [x, y, z] = feet.success;
		const health = numberOf(yield* ask(`data get entity ${player} Health`));
		const food = numberOf(yield* ask(`data get entity ${player} foodLevel`));
		const dimension = /"([^"]+)"\s*$/.exec(yield* ask(`data get entity ${player} Dimension`))?.[1]?.replace(/^minecraft:/, "") ?? null;
		const inventoryReply = yield* ask(`data get entity ${player} Inventory`);
		const inventory = inventoryCounts(inventoryReply.slice(inventoryReply.indexOf("[")));

		const position: Position | null = coordinates ? [tenth(x), tenth(y), tenth(z)] : null;

		return { name: player, online: true, position, dimension, health: health === null ? null : tenth(health), food, deaths, inventory } satisfies PlayerNow;
	});

/** One line for a player: online, where (when given), health, food, deaths and what they carry. */
export const playerLine = (now: PlayerNow): string => {
	if (!now.online) return `${now.name}: offline, ${now.deaths} deaths`;
	const where = now.position === null ? "" : ` at ${now.position.join(" ")}${now.dimension === null || now.dimension.endsWith("bench_task") ? "" : ` in ${now.dimension}`}`;
	const carried = now.inventory.length === 0 ? "nothing" : now.inventory.map(([id, count]) => (count === 1 ? id : `${id} x${count}`)).join(", ");

	return `${now.name}${where}: health ${now.health ?? "?"}/20, food ${now.food ?? "?"}/20, ${now.deaths} deaths; carries ${carried}`;
};

/** What a player's agent did last, from its run's trace and bash records below `agentRun`: turns, spend, the last program and the last command. */
export const agentActivity = (agentRun: string): string => {
	const trace = tryOr(() => readFileSync(join(agentRun, "control", "trace.jsonl"), "utf8"), "");
	let turns = 0;
	let cost = 0;
	let program: string | undefined;

	for (const line of trace.split("\n")) {
		const span: unknown = tryOr(() => JSON.parse(line), undefined);

		if (!Predicate.isObject(span) || !("kind" in span) || !("attrs" in span) || !Predicate.isObject(span.attrs)) continue;

		if (span.kind === "turn") {
			turns += 1;
			cost += "cost" in span.attrs && Predicate.isNumber(span.attrs.cost) ? span.attrs.cost : 0;
		}

		if (span.kind === "execution" && "program" in span.attrs && Predicate.isString(span.attrs.program)) program = span.attrs.program;
	}

	const bashDir = join(agentRun, "records", "bash");

	const last = tryOr(() => readdirSync(bashDir), [])
		.map((name) => Number.parseInt(name, 10))
		.filter((n) => Number.isFinite(n))
		.toSorted((left, right) => right - left)[0];

	const command: unknown = last === undefined ? undefined : tryOr(() => JSON.parse(readFileSync(join(bashDir, `${last}.json`), "utf8")), undefined);
	const commandText = Predicate.isObject(command) && "command" in command && Predicate.isString(command.command) ? command.command.replace(/\s+/g, " ").slice(0, 160) : undefined;

	return [`${turns} model turns, $${cost.toFixed(2)}`, ...(program === undefined ? [] : [`last program ${program}`]), ...(commandText === undefined ? [] : [`last command: ${commandText}`])].join(
		"; ",
	);
};

/** The team's roster names in `teamDir`. */
export const rosterNames = (teamDir: string): ReadonlyArray<string> => {
	const parsed: unknown = tryOr(() => JSON.parse(readFileSync(join(teamDir, TEAM_FILES.roster), "utf8")), []);

	return Array.isArray(parsed) ? parsed.flatMap((entry) => (Predicate.isObject(entry) && "name" in entry && Predicate.isString(entry.name) ? [entry.name] : [])) : [];
};
