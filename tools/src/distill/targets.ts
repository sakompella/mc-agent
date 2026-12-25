import type { AssistantMessage, Message } from "../../../sandbox/src/records.ts";
import { valueText } from "./flags.ts";
import { answersNudge, isNudge, isTextOnly } from "./nudge.ts";
import type { Play } from "./session.ts";

/** The characters of a message's thinking, without the placeholder of redacted reasoning, which is not trained as thinking. */
export const thinkingChars = (message: Message | undefined): number =>
	message?.role === "assistant" ? message.content.reduce((total, part) => total + (part.type === "thinking" && part.thinking !== "[Reasoning redacted]" ? part.thinking.trim().length : 0), 0) : 0;

const busyAt = (play: Play, at: number): boolean | undefined => play.busy?.some(([start, end]) => start <= at && at < end);

/**
 * Whether the text-only turn of message `at` gave up playing: it answers a stop nudge without acting, a stop nudge follows it, or the trace says nothing of the
 * agent's ran when it was written. A text-only turn that yields to a bash command, a program or a heartbeat that still runs is none: the event it waits for
 * starts the next turn.
 */
export const idles = (messages: readonly Message[], play: Play, at: number): boolean => {
	const message = messages[at];

	if (!isTextOnly(message)) return false;

	if (answersNudge(messages, at)) return true;
	const next = messages.slice(at + 1).find((later) => later.role !== "assistant");

	if (isNudge(next)) return true;

	return busyAt(play, message.timestamp) === false;
};

/** A call on the SDK in a turn's code: `core.say(`, `mcsdk.core.observe(`, `bot.walk(`, `core.gui.click(`, `reflex.run(`. */
const SDK_CALL = /\b(?:core|bot|gui|reflex)\.(\w+)\s*\(/g;

/** SDK calls that neither act in the game nor say anything: they read, take control or report back. */
const QUIET_CALLS = new Set(["takeControl", "releaseControl", "observe", "state", "notify", "events", "waitFor", "say"]);

/** A command that runs a program file, and the file: `bun run code/chop.ts`, `bun /library/skills/chop.ts`. */
const PROGRAM_RUN = /\bbun\s+(?:run\s+)?(?:-\S+\s+)*([\w./~$-]+\.ts)\b/g;

/** A command that writes a whole program file, and the file: `cat > code/say.ts <<'EOF'`, `tee code/say.ts`. An append shows only the end of one. */
const PROGRAM_WRITTEN = /(?:(?<![>=])>\s*|\btee\s+)["']?([\w./~$-]+\.ts)\b/g;

/** An import of another file of the agent's, whose calls the program does not show. */
const FILE_IMPORT = /\b(?:from|import)\s*\(?\s*["'][./]/;

/** An objective that asks for chat: an answer, a report or narration in the game's chat. */
const CHAT_OBJECTIVE = /\b(?:say|says|said|tell|answer|chat|reply|narrate|announce)\b/i;

const callText = (message: AssistantMessage): string => message.content.flatMap((part) => (part.type === "toolCall" ? Object.values(part.arguments).map(valueText) : [])).join("\n");

/** Whether `run`, as one command names a program, may be the file `written`, as another does, from the same or another folder: `say.ts` and `code/say.ts`, not `/library/skills/say.ts`. */
const mayBe = (run: string, written: string): boolean => {
	const [one, other] = [run, written].map((path) => `/${path.replace(/^(?:\.?\/)+/, "")}`);

	return one !== undefined && other !== undefined && (one.endsWith(other) || other.endsWith(one));
};

/** Whether `message`, with the text `code` of its calls, runs a program whose calls it does not show: one it did not write itself, or one that imports another file. */
const runsUnseen = (message: AssistantMessage, code: string): boolean => {
	const files = (pattern: RegExp): string[] => [...code.matchAll(pattern)].map((match) => match[1] ?? "");
	const saved = message.content.flatMap((part) => (part.type === "toolCall" && part.name === "write" ? [valueText(part.arguments["path"] ?? "")] : []));
	const written = [...files(PROGRAM_WRITTEN), ...saved];
	const run = files(PROGRAM_RUN);

	return run.some((file) => !written.some((each) => mayBe(file, each))) || (run.length > 0 && FILE_IMPORT.test(code));
};

/**
 * Whether the turn of `message` only chats when its objective asks for no chat: its code says something in the game's chat (a status line to teammates, mostly) and
 * makes no other call that acts in the game, nor runs a program it does not show, which may. Training on it teaches status chat, which a task that scores the first chat line takes as the answer.
 */
export const chatsOnly = (message: Message | undefined, objective: string): boolean => {
	if (message?.role !== "assistant" || CHAT_OBJECTIVE.test(objective)) return false;
	const code = callText(message);

	if (runsUnseen(message, code)) return false;
	const calls = [...code.matchAll(SDK_CALL)].map((match) => match[1] ?? "");

	return calls.includes("say") && calls.every((call) => QUIET_CALLS.has(call));
};

/** How far an assistant message's timestamp may be from its turn's start in the trace: two clock reads on one host, a few ms apart; turns are seconds apart. */
const TURN_STAMP_MS = 50;

/**
 * The assistant turns whose code said `claims` in chat: for each, the `say` of the same words nearest its time (the server's clock and the agent host's may
 * differ), traced back through its execution and bash call to the main turn that started it: the assistant message stamped nearest that turn's start, within
 * `TURN_STAMP_MS`. A claim the trace does not lead to a turn marks none.
 */
export const claimTurns = (messages: readonly Message[], play: Play, claims: readonly { readonly claim: string; readonly at: number }[]): Set<number> =>
	new Set(
		claims.flatMap((claim) => {
			const said = (play.says ?? []).filter((say) => say.text === claim.claim).toSorted((a, b) => Math.abs(a.at - claim.at) - Math.abs(b.at - claim.at))[0];
			const start = said?.turn;

			if (start === undefined) return [];
			const near = messages.flatMap((message, at) => (message.role === "assistant" && Math.abs(message.timestamp - start) <= TURN_STAMP_MS ? [at] : []));
			const turn = near.toSorted((a, b) => Math.abs((messages[a]?.timestamp ?? 0) - start) - Math.abs((messages[b]?.timestamp ?? 0) - start))[0];

			return turn === undefined ? [] : [turn];
		}),
	);
