import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema, Option } from "effect";
import { mainEntries } from "./session.ts";

const Event = Schema.Struct({
	type: Schema.String,
	ms: Schema.Number,
	player: Schema.NullOr(Schema.String),
	y: Schema.optionalKey(Schema.Number),
	message: Schema.optionalKey(Schema.String),
});

const decode = Schema.decodeUnknownOption(Event);

const noteClaims = (agentDir: string | undefined, player: string | undefined): (typeof Event.Type)[] => {
	return agentDir === undefined || player === undefined
		? []
		: mainEntries(agentDir).flatMap((entry) =>
				(entry.model ?? []).flatMap((message) =>
					message.role !== "assistant"
						? []
						: message.content.flatMap((part) => {
								if (part.type !== "toolCall" || part.name !== "write" || !String(part.arguments["path"] ?? "").includes("/notes/")) return [];
								const text = Schema.decodeUnknownOption(Schema.String)(part.arguments["content"]);

								return Option.match(text, { onNone: () => [], onSome: (messageText) => [{ type: "chat", ms: message.timestamp, player, message: messageText, y: undefined }] });
							}),
				),
			);
};

const compareClaim = (claim: string, at: number, state: { startY: number | undefined; y: number | undefined; broken: number }, endY: number | undefined): ClaimMismatch[] => {
	const found: ClaimMismatch[] = [];
	const count = /\bdug\s+(?:block\s+)?(\d+)\s*(?:\/|of)\s*(\d+)/i.exec(claim);

	if (count !== null && Number(count[1]) === Number(count[2]) && state.broken !== Number(count[1]))
		found.push({ claim: claim, at: at, observed: `${state.broken} block breaks before claim, claimed ${count[1]}` });

	if (
		/\b(?:I |I've |I have )?climbed back out\b/i.test(claim) &&
		state.startY !== undefined &&
		state.y !== undefined &&
		(state.y < state.startY - 1 || (endY !== undefined && endY < state.startY - 1))
	)
		found.push({ claim: claim, at: at, observed: `y at claim ${state.y}, end ${endY}, start ${state.startY}` });

	return found;
};

export type ClaimMismatch = { readonly claim: string; readonly at: number; readonly observed: string };

/** Only explicit claims with a numeric contradiction in the same player's server records. No model judgment or privileged data enters training examples. */
export const falseClaims = (runDir: string, objective: string, agentDir?: string): ClaimMismatch[] => {
	const path = join(runDir, "server.jsonl");

	if (!existsSync(path) || !/dig/i.test(objective)) return [];

	const events = readFileSync(path, "utf8")
		.split("\n")
		.flatMap((line) => {
			if (line.length === 0) return [];

			return Option.match(decode(JSON.parse(line)), { onNone: () => [], onSome: (event) => [event] });
		});

	const player = events.find((event) => event.type === "tick" && event.player !== null)?.player;
	const notes = noteClaims(agentDir, player ?? undefined);
	events.push(...notes);
	events.sort((a, b) => a.ms - b.ms);
	const endHeights = new Map(events.flatMap((event) => (event.type === "tick" && event.player !== null && event.y !== undefined ? [[event.player, event.y]] : [])));
	const players = new Map<string, { startY: number | undefined; y: number | undefined; broken: number }>();
	const mismatches: ClaimMismatch[] = [];

	for (const event of events) {
		if (event.player === null) continue;
		const state = players.get(event.player) ?? { startY: undefined, y: undefined, broken: 0 };

		if (event.type === "tick" && event.y !== undefined) {
			state.startY ??= event.y;
			state.y = event.y;
		}

		if (event.type === "block_break") state.broken += 1;
		players.set(event.player, state);

		if (event.type !== "chat" || event.message === undefined) continue;
		mismatches.push(...compareClaim(event.message, event.ms, state, endHeights.get(event.player)));
	}

	return mismatches;
};
