import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Result } from "better-result";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { BadSpec, hostPath, type HostPath, sharedDirAt, type SharedDir } from "./launcher.ts";

/** A player name as the server allows it. */
export const PLAYER_NAME = /^[A-Za-z0-9_]{1,16}$/;

/** A name on the roster: a player, or with `outside`, someone who directs the team from outside the game (a person or a program), who speaks to the players in chat. */
export type TeamMember = { name: string; outside?: true };

const Member = Type.Object({ name: Type.String({ pattern: PLAYER_NAME.source }), outside: Type.Optional(Type.Literal(true)) }, { additionalProperties: false });

const Roster = Type.Array(Member);

/**
 * The team a run plays in, from the directory the runner made: `roster.json` and the shared folder `shared/` that every player's containers mount at `/team`.
 * `player` is this run's own name, one of the roster's.
 */
export type Team = {
	readonly player: string;
	readonly dir: HostPath;
	readonly shared: SharedDir;
	readonly roster: readonly TeamMember[];
};

/** The team in `rawDir` for `player`: the directory, its roster and its shared folder must be there and right, and the player must be on the roster. */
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

		return sharedDirAt(join(dir, "shared")).map((shared) => ({ player, dir, shared, roster }));
	});
