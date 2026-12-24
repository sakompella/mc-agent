import { existsSync } from "node:fs";
import { readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fieldOf } from "@lamo/core/json";
import { parseJson } from "@lamo/core/python-json";
import { Clientbound, ClientboundPhases, type PhasedPacket } from "./mc-wire.ts";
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

/**
 * What a replay needs before a Respawn to stand on its own: the connection's header (login, configuration, the play Login and what the server sends before
 * the first chunks) and every change to the player list since, as the client draws no player it has no list entry for.
 */
export class ConnectionHeader {
	private readonly header: Array<Buffer> = [];
	private readonly listChanges: Array<Buffer> = [];
	private done = false;

	/** Keeps `packet` when it belongs to the header (answering true) or changes the player list. */
	add({ phase, id }: PhasedPacket, packet: Buffer): boolean {
		if (!this.done) {
			this.done = phase === "play" && (id === Clientbound.chunkBatchStart || id === Clientbound.levelChunkWithLight);

			if (!this.done) {
				this.header.push(Buffer.from(packet));

				return true;
			}
		}

		if (phase === "play" && (id === Clientbound.playerInfoRemove || (id === Clientbound.playerInfoUpdate && ((packet[1] ?? 0) & 1) === 1))) this.listChanges.push(Buffer.from(packet));

		return false;
	}

	get packets(): ReadonlyArray<Buffer> {
		return [...this.header, ...this.listChanges];
	}
}

/** The entry of a cut that holds the player's GUI clicks in its window, one JSON line each: `{"time", "packet", "data"}` on the clock of the records (`run-viewer/README.md`, "GUI"). */
export const CLICKS = "clicks.jsonl";

/** The clicks sidecar of a connection file in a spool, `PLAYER-STAMP.clicks.jsonl` beside `PLAYER-STAMP.mcpr` (or its `.mcpr.part`). */
export const clicksPath = (replay: string): string => replay.replace(/\.mcpr(\.part)?$/, `.${CLICKS}`);

/** The clicks of `source` (a connection file whose date is `date`) from `from` to the window's end, as lines on the clock of a cut that starts at the window's start. */
const clicksIn = async (source: string, date: number, from: number, window: Window): Promise<ReadonlyArray<string>> => {
	const text = await readFile(clicksPath(source), "utf8").catch(() => "");

	return text
		.split("\n")
		.filter((line) => line !== "")
		.flatMap((line) => {
			const click = parseJson(line);
			const at = date + Number(fieldOf(click, "time"));

			return at < from || at > window.end ? [] : [JSON.stringify({ time: Math.max(0, at - window.start), packet: fieldOf(click, "packet"), data: fieldOf(click, "data") })];
		});
};

const isRespawn = ({ phase, id }: PhasedPacket): boolean => phase === "play" && id === Clientbound.respawn;

/**
 * Writes to `out` the part of a connection's replay that `window` covers, as a replay of its own. `sources` are the connection's files in order (`.mcpr` or an open
 * `.mcpr.part`, see `connectionFiles`): a later one begins with a copy of the header, then the Respawn it was started at, so it is read from that Respawn on.
 * The cut is the header, the player list changes up to its start, then the records from the first Respawn at or after the window's start (a run's setup moves
 * the player into the task world, which sends fresh chunks) up to its end, or from the window's start when no Respawn falls in it. Times count from the window's
 * start, which becomes the replay's date; the header is at time 0. The player's GUI clicks from the sources' sidecars over the same span go in its `clicks.jsonl`.
 * Undefined when no record falls in the window.
 */
export const cutReplay = async (sources: ReadonlyArray<string>, window: Window, out: string): Promise<Written | undefined> => {
	const header = new ConnectionHeader();
	const first = new ClientboundPhases();
	let connection: Connection | undefined;
	let writer: McprWriter | undefined;
	let fromRespawn = false;
	let beganAt = window.start;
	const read: Array<readonly [string, number]> = [];
	let count = 0;
	let last = 0;

	const begin = async (atRespawn: boolean, of: Connection, at: number): Promise<McprWriter> => {
		await writer?.abandon();

		const started = new McprWriter(out, { ...of, date: window.start, part: 0 });

		for (const packet of header.packets) started.record(0, packet);

		count = header.packets.length;
		fromRespawn = atRespawn;
		beganAt = at;
		writer = started;

		return started;
	};

	files: for (const [index, source] of sources.entries()) {
		const replay = await openReplay(source);
		const phases = index === 0 ? first : new ClientboundPhases();
		let copied = index > 0;

		connection ??= replay.connection;
		read.push([source, replay.connection.date]);

		for await (const { time, packet } of replay.records()) {
			const at = replay.connection.date + time;

			if (at > window.end) break files;

			const phased = phases.read(packet);

			if (copied && !isRespawn(phased)) continue;

			copied = false;

			if (header.add(phased, packet)) continue;

			const respawn = isRespawn(phased) && at >= window.start;
			const target = respawn && !fromRespawn ? await begin(true, replay.connection, at) : (writer ?? (at >= window.start ? await begin(false, replay.connection, at) : undefined));

			if (target === undefined) continue;

			last = Math.max(0, at - window.start);
			target.record(last, packet);
			count += 1;
		}
	}

	if (writer === undefined || connection === undefined) return undefined;

	const clicks = (await Promise.all(read.map(([source, date]) => clicksIn(source, date, beganAt, window)))).flat();

	await writer.finish(metaData({ ...connection, date: window.start, part: 0 }, first, last), clicks.length === 0 ? [] : [[CLICKS, Buffer.from(clicks.map((line) => `${line}\n`).join(""))]]);

	return { records: count, duration: last };
};

/**
 * Finishes a `.mcpr.part` a proxy left behind (it was killed): its whole records become `PATH.mcpr` with metadata. Undefined, and the `.part` removed, when it has no record.
 * The `.part` is read from `.part.old` while the new one is written, so an `.old` there already is the whole copy an interrupted finish left. When this one fails, the `.part` is put back.
 */
export const finishPart = async (part: string): Promise<Written | undefined> => {
	const path = part.slice(0, -".part".length);
	const old = `${part}.old`;

	if (!existsSync(old)) await rename(part, old);

	let writer: McprWriter | undefined;

	try {
		const { connection, records } = await openReplay(old);
		writer = new McprWriter(path, connection);
		const phases = new ClientboundPhases();
		let count = 0;
		let last = 0;

		for await (const { time, packet } of records()) {
			phases.read(packet);
			writer.record(time, packet);
			count += 1;
			last = time;
		}

		if (count === 0) await writer.abandon();
		else await writer.finish(metaData(connection, phases, last));

		await rm(old);

		return count === 0 ? undefined : { records: count, duration: last };
	} catch (error) {
		await writer?.abandon();
		await rename(old, part);

		throw error;
	}
};

/** The files a cut reads, and the files of the player's later connections in the window, which a replay of one connection leaves out. */
export interface ConnectionFiles {
	readonly sources: ReadonlyArray<string>;
	readonly leftOut: ReadonlyArray<string>;
}

/**
 * The files of `player`'s connection in `spool` that `window` covers, in order: the part open at the window's start (else the first that began in the window),
 * then the later parts of the same connection that began by the window's end. A player who reconnected in the window has later connections, `leftOut`.
 */
export const connectionFiles = async (spool: string, player: string, window: Window): Promise<ConnectionFiles> => {
	const names = (await readdir(spool)).filter((name) => name.startsWith(`${player}-`) && (name.endsWith(".mcpr") || name.endsWith(".mcpr.part")));
	const found: Array<{ readonly path: string; readonly connection: Connection }> = [];

	for (const name of names) {
		const path = join(spool, name);

		const connection = await openReplay(path).then(
			(replay) => replay.connection,
			() => undefined,
		);

		if (connection !== undefined && connection.player === player && connection.date <= window.end) found.push({ path, connection });
	}

	const ordered = found.toSorted((a, b) => a.connection.date - b.connection.date);
	const first = ordered.findLast((each) => each.connection.date <= window.start) ?? ordered[0];

	if (first === undefined) return { sources: [], leftOut: [] };

	return {
		sources: ordered.flatMap((each) => (each.connection.start === first.connection.start && each.connection.part >= first.connection.part ? [each.path] : [])),
		leftOut: ordered.flatMap((each) => (each.connection.start > first.connection.start ? [each.path] : [])),
	};
};
