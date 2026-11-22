import { appendFileSync, closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { Result } from "better-result";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { TeamMember } from "../../mcsdk/src/public.ts";
import { BadSpec, hostPath, type HostPath, sharedDirAt, type SharedDir } from "./launcher.ts";

/** A player name as the server allows it. */
export const PLAYER_NAME = /^[A-Za-z0-9_]{1,16}$/;

/** A roster entry as the runner writes it; its optional `personality` is not used here. */
/** A name on the roster: a player, or with `outside`, someone who directs the team from outside the game (a person or a program), whom the players may message. */
const Member = Type.Object({ name: Type.String({ pattern: PLAYER_NAME.source }), outside: Type.Optional(Type.Literal(true)) }, { additionalProperties: false });

export type { TeamMember };

const Roster = Type.Array(Member);

/** One line of the team's mailbox, `mail.jsonl`: who sent it, to whom (a roster name or `all`), and the text. */
export type MailLine = { time: string; from: string; to: string; text: string };

const MailLineSchema = Type.Object({ time: Type.String(), from: Type.String(), to: Type.String(), text: Type.String() });

/**
 * The team a run plays in, from the directory the runner made: `roster.json`, the mailbox `mail.jsonl`, and the shared folder `shared/` that every player's containers mount at `/team`.
 * `player` is this run's own name, one of the roster's.
 */
export type Team = {
	readonly player: string;
	readonly dir: HostPath;
	readonly mail: string;
	readonly shared: SharedDir;
	readonly roster: readonly TeamMember[];
};

/** The team in `rawDir` for `player`: the directory, its roster, its mailbox and its shared folder must be there and right, and the player must be on the roster. */
export const teamAt = (rawDir: string, player: string): Result<Team, BadSpec> =>
	hostPath(rawDir).andThen((dir) => {
		const refuse = (why: string) => Result.err(new BadSpec({ message: `team directory ${dir} ${why}` }));

		if (!PLAYER_NAME.test(player)) return refuse(`needs --player to be a player name (1 to 16 letters, digits or underscores), not ${JSON.stringify(player)}`);
		const text = Result.try(() => readFileSync(join(dir, "roster.json"), "utf8"));

		if (text.isErr()) return refuse("has no readable roster.json");
		const parsed = Result.try(() => JSON.parse(text.value));

		if (parsed.isErr() || !Value.Check(Roster, parsed.value)) return refuse("has a roster.json that is not a JSON array of { name, outside? } with player names");
		const roster: TeamMember[] = parsed.value.map(({ name, outside }) => (outside === true ? { name, outside } : { name }));

		if (new Set(roster.map((member) => member.name)).size !== roster.length) return refuse("has a roster.json that names a player twice");

		if (!roster.some((member) => member.name === player && member.outside !== true)) return refuse(`has a roster.json without the player ${player}`);
		const mail = join(dir, "mail.jsonl");

		if (!Result.try(() => lstatSync(mail).isFile()).unwrapOr(false)) return refuse("has no mail.jsonl file");

		return sharedDirAt(join(dir, "shared")).map((shared) => ({ player, dir, mail, shared, roster }));
	});

/** Appends one line to the mailbox in a single append-mode write, so lines that players write at once do not mix. */
export const postMail = (mail: string, line: MailLine): void => appendFileSync(mail, `${JSON.stringify(line)}\n`);

/** Whether `player` is to hear `line`: it is to them, or to all and not from them. */
export const isFor = (player: string, line: MailLine): boolean => line.to === player || (line.to === "all" && line.from !== player);

/**
 * Reads the mailbox `path` from its start, `poll` by `poll`, and hands `hear` each complete line that is for `player`: the runner makes a fresh mailbox for each team run, so a message
 * sent before this player's runtime started is heard at its start.
 * A line still being written (no newline yet) waits for the next poll; a line that is not a mail line is dropped; a mailbox that shrank was replaced, and is read again from its start.
 */
export const mailReader = (path: string, player: string, hear: (line: MailLine) => void) => {
	let offset = 0;

	return {
		poll: () => {
			const opened = Result.try(() => openSync(path, "r"));

			if (opened.isErr()) return;
			const fd = opened.value;

			try {
				const size = fstatSync(fd).size;

				if (size < offset) offset = 0;

				if (size === offset) return;
				const bytes = Buffer.alloc(size - offset);
				const read = readSync(fd, bytes, 0, bytes.length, offset);
				const end = bytes.subarray(0, read).lastIndexOf(0x0a);

				if (end === -1) return;
				offset += end + 1;

				for (const text of bytes.subarray(0, end).toString("utf8").split("\n")) {
					const line = Result.try(() => JSON.parse(text));

					if (line.isOk() && Value.Check(MailLineSchema, line.value) && isFor(player, line.value)) hear(line.value);
				}
			} finally {
				closeSync(fd);
			}
		},
	};
};

/** How often the mailbox is read, in milliseconds. */
export const MAIL_POLL_MS = 500;

/** Follows the mailbox from its start, every `MAIL_POLL_MS`, until the returned `stop` is called. */
export const followMail = (path: string, player: string, hear: (line: MailLine) => void): (() => void) => {
	const reader = mailReader(path, player, hear);
	const timer = setInterval(reader.poll, MAIL_POLL_MS);

	return () => clearInterval(timer);
};
