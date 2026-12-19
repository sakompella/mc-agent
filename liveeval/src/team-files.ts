import { appendFileSync, chmodSync, mkdirSync, readdirSync } from "node:fs";
import { copyTree } from "@lamo/core/copy-tree";
import { dirname, join } from "node:path";
import { Effect, FileSystem, Predicate, Ref, Schema } from "effect";
import type { RosterEntry } from "./team.ts";
import { serverEvents, serverRunId, Telemetry } from "./telemetry.ts";

/** A team run's directory (ADR-0048): the roster, the chat log, the shared folder every sandbox mounts, and the players' own folders kept between runs. */

/**
 * The team's files: the roster, the team's chat as the server heard it (one JSON line `{ time, from, text }` a message, which the runner appends as it polls),
 * and the folder every sandbox mounts at /team (sandbox/src/cli.ts, `--team-dir`).
 */
export const TEAM_FILES = { roster: "roster.json", chat: "chat.jsonl", shared: "shared", record: "team.json", live: "live.json" } as const;

const SHARED_DIRS = ["plans", "notes", "tools", "home"] as const;

/** Fills the team's run directory, made empty for this run: the roster (names only: a personality is told only to its own player), an empty chat log, and the shared folder with its first subfolders, open to the containers' user, which is not this one. */
export const setUpTeamDir = (dir: string, roster: ReadonlyArray<RosterEntry>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		yield* fs.writeFileString(
			`${dir}/${TEAM_FILES.roster}`,
			`${JSON.stringify(
				roster.map(({ name }) => ({ name })),
				null,
				2,
			)}\n`,
		);
		yield* fs.writeFileString(`${dir}/${TEAM_FILES.chat}`, "");

		for (const sub of ["", ...SHARED_DIRS.map((name) => `/${name}`)]) {
			const path = `${dir}/${TEAM_FILES.shared}${sub}`;

			yield* fs.makeDirectory(path, { recursive: true });
			yield* Effect.sync(() => chmodSync(path, 0o777));
		}
	});

/** Opens `path` and everything under it to the containers' user, which is not this one: folders to all, files readable and writable by all. */
const openToAll = (path: string): void => {
	chmodSync(path, 0o777);

	for (const entry of readdirSync(path, { withFileTypes: true })) {
		if (entry.isDirectory()) openToAll(join(path, entry.name));
		else if (entry.isFile()) chmodSync(join(path, entry.name), 0o666);
	}
};

/** A player's folder could not be copied between the team's shared folder and its team home. */
export class HomeNotCopied extends Schema.TaggedError<HomeNotCopied>()("HomeNotCopied", { from: Schema.String, reason: Schema.String }) {
	override get message(): string {
		return `cannot copy ${this.from}: ${this.reason}`;
	}
}

/**
 * Copies a player's folder `from` to `to`, which must not exist yet: folders and regular files only. A container writes the shared folder, so a symlink, FIFO, socket or device
 * it left there is skipped, never followed or opened; a `from` that is no folder itself gives an empty one.
 */
const copyHome = (from: string, to: string) =>
	Effect.try({
		try: () => {
			mkdirSync(dirname(to), { recursive: true });

			if (copyTree(from, to).includes(".")) mkdirSync(to, { mode: 0o700 });
		},
		catch: (error) => new HomeNotCopied({ from, reason: String(error) }),
	});

/** Where team home `name` keeps each player's folder between runs: beside the runs directory. */
export const teamHomeDir = (runsDir: string, name: string): string => join(dirname(runsDir), "team-homes", name);

/** Makes each player's own folder `home/PLAYER` in the team's shared folder, open to the containers' user, from its folder in team home `home` when it has one. */
export const bringHomes = (home: string | undefined, shared: string, players: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		for (const player of players) {
			const into = join(shared, "home", player);

			if (home !== undefined && (yield* fs.exists(join(home, player)))) yield* copyHome(join(home, player), into);
			else yield* fs.makeDirectory(into, { recursive: true });
			yield* Effect.sync(() => openToAll(into));
		}
	});

/**
 * Keeps `player`'s folder from the team's shared folder in team home `home`, in place of what the home had. The folder is copied beside the home's first (no
 * player's name starts with a dot), so a copy that fails, on a file the container left unreadable say, leaves what the home had.
 */
export const keepHome = (home: string, shared: string, player: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const kept = join(home, player);
		const copy = join(home, `.${player}.copy`);

		yield* fs.makeDirectory(home, { recursive: true });
		yield* fs.remove(copy, { recursive: true, force: true });
		yield* copyHome(join(shared, "home", player), copy);
		yield* fs.remove(kept, { recursive: true, force: true });
		yield* fs.rename(copy, kept);
	});

/**
 * Appends to the team's chat log the players' chat the server's telemetry heard since the last call: `heard` counts the chat events already appended. Chat that
 * starts with `/` is a command, not chat.
 */
export const appendChat = (runId: string, chatLog: string, heard: Ref.Ref<number>) =>
	Effect.gen(function* () {
		const telemetry = yield* Telemetry;

		const chat = serverEvents(yield* telemetry.events(serverRunId(runId))).flatMap((event) =>
			event.type === "chat" && event.player !== null && Predicate.isString(event["message"]) ? [{ time: new Date(event.ms).toISOString(), from: event.player, text: event["message"] }] : [],
		);

		const fresh = chat.slice(yield* Ref.get(heard)).filter((line) => !line.text.startsWith("/"));

		yield* Ref.set(heard, chat.length);

		if (fresh.length > 0) yield* Effect.sync(() => appendFileSync(chatLog, fresh.map((line) => `${JSON.stringify(line)}\n`).join("")));
	}).pipe(Effect.ignore);

export const countLines = (path: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		return (yield* fs.readFileString(path)).split("\n").filter((line) => line.trim() !== "").length;
	}).pipe(Effect.orElseSucceed(() => 0));
