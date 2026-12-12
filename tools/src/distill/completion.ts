import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Predicate } from "effect";
import { HELPER, QUESTION } from "@lamo/liveeval/bench-tasks";
import { numbersIn, spokenIn } from "@lamo/liveeval/chat";
import { type ServerEvent, serverEvents } from "@lamo/liveeval/telemetry";

/** A completion check of a run the harness did not score done, by its server telemetry (`server.jsonl`): the name of the check, and whether the run passed it. */
export type Checked = { readonly check: "answer" | "dig-pillar"; readonly done: boolean };

/** What a check needs of a run: the directory with its server telemetry (`serverDirOf`), its player, its objective and, for a bench answer, the right answer. */
export type Checkable = { readonly serverDir: string; readonly player: string; readonly objective: string; readonly answer: number | undefined };

/**
 * Whether the player answered the asker's question right, as the current bench verifier judges it: its first chat line or whisper after the question is the answer,
 * right when the only number it says is `answer`. Runs recorded before whispers counted (#282) scored a whispered answer as none.
 */
const answered = (events: readonly ServerEvent[], player: string, answer: number): boolean => {
	const lines = events.flatMap((event) => spokenIn(event) ?? []);
	const question = lines.findIndex((line) => line.player === HELPER && line.message === QUESTION);
	const reply = question < 0 ? undefined : lines.slice(question + 1).find((line) => line.player === player);
	const numbers = numbersIn(reply?.message ?? "");

	return numbers.size === 1 && numbers.has(answer);
};

/** A dig-and-pillar objective: dig straight down N blocks, then pillar back up; one that asks to name a favourite block in chat at the end. */
const DIG_PILLAR = /\bdig (?:straight )?down (\d+) blocks?\b.*\bpillar/is;

const FAVOURITE = /\bfavou?rite\b/i;

/**
 * Whether the player dug `depth` blocks below where it started and then got back to that height or above by placing blocks, before any death, and, when the
 * objective asks for it, said its favourite block in chat at or after that point. The check reads only server telemetry; nothing of it enters an example.
 */
const dugAndPillared = (events: readonly ServerEvent[], player: string, depth: number, favourite: boolean): boolean => {
	const own = events.filter((event) => event.player === player);
	const heights = own.flatMap((event) => (event.type === "tick" && Predicate.isNumber(event["y"]) ? [{ ms: event.ms, y: event["y"] }] : []));
	const start = heights[0];

	if (start === undefined) return false;
	const death = own.find((event) => event.type === "death")?.ms ?? Number.POSITIVE_INFINITY;
	const bottom = heights.find((height) => height.y <= start.y - depth && height.ms < death);
	const placed = bottom === undefined ? undefined : own.find((event) => event.type === "block_place" && event.ms >= bottom.ms);
	const back = placed === undefined ? undefined : heights.find((height) => height.ms >= placed.ms && height.y >= start.y && height.ms < death);

	if (back === undefined) return false;

	return !favourite || own.some((event) => event.ms >= back.ms && FAVOURITE.test(spokenIn(event)?.message ?? ""));
};

const readEvents = (serverDir: string): readonly ServerEvent[] | undefined => {
	const path = join(serverDir, "server.jsonl");

	return existsSync(path) ? serverEvents(readFileSync(path, "utf8")) : undefined;
};

/** The telemetry check that fits the run, and its verdict; undefined for a run no check fits or one without telemetry. */
export const checkCompletion = (run: Checkable): Checked | undefined => {
	const dig = DIG_PILLAR.exec(run.objective);

	if (run.answer === undefined && dig === null) return undefined;
	const events = readEvents(run.serverDir);

	if (events === undefined) return undefined;

	if (run.answer !== undefined) return { check: "answer", done: answered(events, run.player, run.answer) };

	return { check: "dig-pillar", done: dugAndPillared(events, run.player, Number(dig?.[1]), FAVOURITE.test(run.objective)) };
};
