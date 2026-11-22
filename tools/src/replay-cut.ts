import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Clientbound, ClientboundPhases, type Phase } from "./mc-wire.ts";
import { type Connection, McprWriter, metaData, openReplay } from "./mcpr.ts";

/** A span of wall-clock time, milliseconds since the epoch. */
export interface Window {
	readonly start: number;
	readonly end: number;
}

export interface Written {
	readonly records: number;
	readonly duration: number;
}

/** A change to the player list: a cut keeps these from the part it leaves out, since the client draws no player it has no list entry for. */
const playerListChange = (phase: Phase, id: number, packet: Buffer): boolean =>
	phase === "play" && (id === Clientbound.playerInfoRemove || (id === Clientbound.playerInfoUpdate && ((packet[1] ?? 0) & 1) === 1));

/**
 * Writes to `out` the part of the connection's replay at `source` (`.mcpr` or open `.mcpr.part`) that `window` covers, as a replay of its own:
 * the header (login, configuration, the play Login and what the server sends before the first chunks), the player list changes in between, then the records
 * from the first Respawn at or after the window's start (a run's setup moves the player into the task world, which sends fresh chunks) up to its end, or from
 * the window's start when no Respawn falls in it. Times count from the window's start, which becomes the replay's date; the header is at time 0.
 * Undefined when no record falls in the window.
 */
export const cutReplay = async (source: string, window: Window, out: string): Promise<Written | undefined> => {
	const { connection, records } = await openReplay(source);
	const phases = new ClientboundPhases();
	const header: Array<Buffer> = [];
	const listChanges: Array<Buffer> = [];
	let headerDone = false;
	let writer: McprWriter | undefined;
	let fromRespawn = false;
	let count = 0;
	let last = 0;

	const begin = async (atRespawn: boolean): Promise<McprWriter> => {
		await writer?.abandon();

		const started = new McprWriter(out, { date: window.start, player: connection.player, serverName: connection.serverName });

		for (const packet of [...header, ...listChanges]) started.record(0, packet);

		count = header.length + listChanges.length;
		fromRespawn = atRespawn;
		writer = started;

		return started;
	};

	for await (const { time, packet } of records()) {
		const at = connection.date + time;

		if (at > window.end) break;

		const { phase, id } = phases.read(packet);

		if (!headerDone) {
			headerDone = phase === "play" && (id === Clientbound.chunkBatchStart || id === Clientbound.levelChunkWithLight);

			if (!headerDone) {
				header.push(Buffer.from(packet));
				continue;
			}
		}

		const respawn = phase === "play" && id === Clientbound.respawn && at >= window.start;

		if (!fromRespawn && playerListChange(phase, id, packet)) listChanges.push(Buffer.from(packet));

		const target = respawn && !fromRespawn ? await begin(true) : (writer ?? (at >= window.start ? await begin(false) : undefined));

		if (target === undefined) continue;

		last = Math.max(0, at - window.start);
		target.record(last, packet);
		count += 1;
	}

	if (writer === undefined) return undefined;

	await writer.finish(metaData({ date: window.start, player: connection.player, serverName: connection.serverName }, phases, last));

	return { records: count, duration: last };
};

/** Finishes a `.mcpr.part` a proxy left behind (it was killed): its whole records become `PATH.mcpr` with metadata. Undefined, and the `.part` removed, when it has no record. */
export const finishPart = async (part: string): Promise<Written | undefined> => {
	const path = part.slice(0, -".part".length);
	const old = `${part}.old`;

	await rename(part, old);

	try {
		const { connection, records } = await openReplay(old);
		const writer = new McprWriter(path, connection);
		const phases = new ClientboundPhases();
		let count = 0;
		let last = 0;

		for await (const { time, packet } of records()) {
			phases.read(packet);
			writer.record(time, packet);
			count += 1;
			last = time;
		}

		if (count === 0) {
			await writer.abandon();

			return undefined;
		}

		await writer.finish(metaData(connection, phases, last));

		return { records: count, duration: last };
	} finally {
		await rm(old, { force: true });
	}
};

/** The replay of `player`'s connection in `spool` that was open in `window`: of the files whose connection began by the window's end, the latest. */
export const connectionFile = async (spool: string, player: string, window: Window): Promise<{ readonly path: string; readonly connection: Connection } | undefined> => {
	const names = (await readdir(spool)).filter((name) => name.startsWith(`${player}-`) && (name.endsWith(".mcpr") || name.endsWith(".mcpr.part")));
	let best: { readonly path: string; readonly connection: Connection } | undefined;

	for (const name of names) {
		const path = join(spool, name);

		const connection = await openReplay(path).then(
			(replay) => replay.connection,
			() => undefined,
		);

		if (connection !== undefined && connection.player === player && connection.date <= window.end && (best === undefined || connection.date > best.connection.date)) best = { path, connection };
	}

	return best;
};
