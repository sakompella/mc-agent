import { readFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { Rcon, rconTarget } from "../rcon.ts";
import { Sets } from "../site.ts";
import { chomp, type Environment, err } from "./process.ts";

/** The reply to an RCON command, or why there is none, as `tools/src/rcon.ts` says it. */
export interface RconAnswer {
	readonly ok: boolean;
	readonly text: string;
}

const unanswered = (reason: string): Effect.Effect<RconAnswer> => Effect.succeed({ ok: false, text: reason });

/** The answer to one RCON command to the server of set `set`, which `env` and the set's settings file name. */
export const rcon = (root: string, env: Environment, set: string, command: string): Promise<RconAnswer> =>
	Effect.gen(function* () {
		const target = yield* rconTarget(yield* (yield* Sets).named(set), root);

		const reply = yield* Rcon.use((connection) => connection.command(command)).pipe(Effect.provide(Rcon.layer(target)));

		return { ok: true, text: reply };
	}).pipe(
		Effect.provide(Sets.layer(root, { ...env, LAMO_SET: set })),
		Effect.provide(BunServices.layer),
		Effect.catchTags({ RconUnavailable: (failure) => unanswered(`rcon: ${failure.message}`), ConfigInvalid: (failure) => unanswered(failure.message) }),
		Effect.runPromise,
	);

/** Whether the server's answer to `list` names `player` as a whole word, as `grep -w` reads it: tb_lamo is not lamo. */
export const playerOnline = (list: string, player: string): boolean => new RegExp(`(?<![A-Za-z0-9_])${RegExp.escape(player)}(?![A-Za-z0-9_])`).test(list);

/** The players in the server's answer to `list`, undefined when it is no such answer. */
export const playersOnline = (list: string): ReadonlyArray<string> | undefined =>
	/players online:(.*)$/s
		.exec(list)?.[1]
		?.split(",")
		.map((name) => name.trim())
		.filter((name) => name !== "");

/** A bridge's answer to `GET /health`: whether it came, and what it said. */
export interface Health {
	readonly answered: boolean;
	readonly body: string;
}

/** The bridge's answer to a GET of `url`, with the token from `tokenFile`; unanswered when the bridge does not answer within 5 seconds. */
export const bridgeGet = async (url: string, tokenFile: string): Promise<Health> => {
	let token = "";

	try {
		token = chomp(readFileSync(tokenFile, "utf8"));
	} catch {
		err(`no bridge token file ${tokenFile}\n`);
	}

	try {
		const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });

		return { answered: true, body: await response.text() };
	} catch {
		return { answered: false, body: "" };
	}
};

/** Whether a bridge's /health answer says the client is up. */
export const healthy = (health: Health): boolean => health.answered && health.body.includes('"ok":true');
