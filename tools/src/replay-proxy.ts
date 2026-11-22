import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { stamp } from "./local-time.ts";
import { McprWriter, readMcpr, type ReplayMetaData, type ReplayRecord } from "./mcpr.ts";
import { angle, f32, f64, Frames, framePacket, packet, PacketReader, readVarInt, varInt } from "./mc-wire.ts";
import { type ServerAddress, Sets } from "./site.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

/** Minecraft 1.21.11; the packet ids below are this protocol's. */
export const PROTOCOL = 774;

const MC_VERSION = "1.21.11";

const Clientbound = {
	loginSuccess: 0x02,
	loginCompression: 0x03,
	finishConfiguration: 0x03,
	addEntity: 0x01,
	animate: 0x02,
	entityPositionSync: 0x23,
	login: 0x30,
	respawn: 0x50,
	rotateHead: 0x51,
	setEntityData: 0x61,
	startConfiguration: 0x74,
} as const;

const Serverbound = {
	intention: 0x00,
	loginStart: 0x00,
	loginAcknowledged: 0x03,
	finishConfiguration: 0x03,
	configurationAcknowledged: 0x0f,
	movePosition: 0x1d,
	movePositionRotation: 0x1e,
	moveRotation: 0x1f,
	swing: 0x3c,
} as const;

/** `minecraft:player` in the entity type registry of 1.21.11. */
const PLAYER_ENTITY_TYPE = 155;

/** The handshake's next state for a login, and for a login after a transfer. */
const LOGIN_INTENTS = new Set([2, 3]);

export type Phase = "login" | "configuration" | "play";

/** Where the recording player is, from its serverbound movement: the server never echoes it, so the proxy adds that player to the replay itself. */
interface Self {
	entityId: number;
	uuid: Buffer;
	x: number;
	y: number;
	z: number;
	yaw: number;
	pitch: number;
	onGround: boolean;
	placed: boolean;
	spawned: boolean;
	/** The server's entity data for the player, held until the player is added. */
	pending: Array<Buffer>;
}

export interface Recording {
	readonly record: (time: number, packet: Buffer) => void;
}

/**
 * Follows one connection's packets both ways and records the clientbound ones from the login phase on, as ReplayMod's format 14 has them: decompressed, Set Compression left out.
 * `begin` is called with the player's name at Login Start and receives the records. A connection that is a status ping or another protocol is only forwarded.
 */
export class Recorder {
	private readonly toClient = new Frames();
	private readonly toServer = new Frames();
	private threshold = -1;
	private clientPhase: Phase = "login";
	private serverPhase: Phase | "handshake" = "handshake";
	private recording: Recording | undefined;
	private self: Self | undefined;
	private uuid = Buffer.alloc(16);
	private entityId = -1;
	private lastTime = 0;
	/** Why parsing stopped: a status request, another protocol or a packet that did not read. A login was being recorded when `serverName` is set. */
	stopped: string | undefined;
	player: string | undefined;
	serverName = "";
	records = 0;

	constructor(
		private readonly startedAt: number,
		private readonly begin: (player: string) => Recording,
	) {}

	clientbound(chunk: Buffer, now: number): void {
		this.follow(() => {
			for (const frame of this.toClient.push(chunk)) this.fromServer(framePacket(frame, this.threshold), now - this.startedAt);
		});
	}

	serverbound(chunk: Buffer, now: number): void {
		this.follow(() => {
			for (const frame of this.toServer.push(chunk)) this.fromClient(framePacket(frame, this.threshold), now - this.startedAt);
		});
	}

	metadata(date: number, generator: string): ReplayMetaData {
		const uuid = this.uuid.toString("hex");

		return {
			singleplayer: false,
			serverName: this.serverName,
			duration: this.lastTime,
			date,
			mcversion: MC_VERSION,
			fileFormat: "MCPR",
			fileFormatVersion: 14,
			protocol: PROTOCOL,
			generator,
			selfId: this.entityId,
			players: [`${uuid.slice(0, 8)}-${uuid.slice(8, 12)}-${uuid.slice(12, 16)}-${uuid.slice(16, 20)}-${uuid.slice(20)}`],
		};
	}

	/** Parsing stops at the first packet that does not read, and the connection is then only forwarded; what was recorded stays. */
	private follow(parse: () => void): void {
		if (this.stopped !== undefined) return;

		try {
			parse();
		} catch (error) {
			this.stopped = error instanceof Error ? error.message : String(error);
		}
	}

	private record(time: number, bytes: Buffer): void {
		this.lastTime = time;
		this.records += 1;
		this.recording?.record(time, bytes);
	}

	private fromServer(bytes: Buffer, time: number): void {
		const reader = new PacketReader(bytes);
		const id = reader.varInt();

		if (this.clientPhase === "login") {
			if (id === Clientbound.loginCompression) {
				this.threshold = reader.varInt();

				return;
			}

			if (id === Clientbound.loginSuccess) {
				this.uuid = Buffer.from(reader.uuid());
				this.clientPhase = "configuration";
			}
		} else if (this.clientPhase === "configuration") {
			if (id === Clientbound.finishConfiguration) this.clientPhase = "play";
		} else if (id === Clientbound.startConfiguration) {
			this.clientPhase = "configuration";
		} else if (id === Clientbound.login) {
			this.entityId = reader.i32();
			this.self = { entityId: this.entityId, uuid: this.uuid, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, onGround: false, placed: false, spawned: false, pending: [] };
		} else if (id === Clientbound.respawn && this.self !== undefined) {
			this.self.placed = false;
			this.self.spawned = false;
		} else if (id === Clientbound.setEntityData && this.self !== undefined && !this.self.spawned && reader.varInt() === this.self.entityId) {
			this.self.pending.push(Buffer.from(bytes));
		}

		this.record(time, bytes);
	}

	private fromClient(bytes: Buffer, time: number): void {
		const reader = new PacketReader(bytes);
		const id = reader.varInt();

		if (this.serverPhase === "handshake") {
			const protocol = reader.varInt();
			const host = reader.string();
			const port = reader.u16();
			const intent = reader.varInt();

			if (id !== Serverbound.intention || !LOGIN_INTENTS.has(intent)) throw new Error("not a login");

			this.serverName = `${host}:${port}`;

			if (protocol !== PROTOCOL) throw new Error(`protocol ${protocol}, not ${PROTOCOL} (${MC_VERSION})`);

			this.serverPhase = "login";
		} else if (this.serverPhase === "login") {
			if (id === Serverbound.loginStart) {
				this.player = reader.string();
				this.recording = this.begin(this.player);
			} else if (id === Serverbound.loginAcknowledged) {
				this.serverPhase = "configuration";
			}
		} else if (this.serverPhase === "configuration") {
			if (id === Serverbound.finishConfiguration) this.serverPhase = "play";
		} else if (id === Serverbound.configurationAcknowledged) {
			this.serverPhase = "configuration";
		} else if (this.self !== undefined && this.clientPhase === "play") {
			this.move(this.self, id, reader, time);
		}
	}

	/** Adds the player to the replay at its first position after a login or respawn, then moves it as it reports moving. */
	private move(self: Self, id: number, reader: PacketReader, time: number): void {
		if (id === Serverbound.swing) {
			if (self.spawned) this.record(time, packet(Clientbound.animate, varInt(self.entityId), Buffer.from([reader.varInt() === 0 ? 0 : 3])));

			return;
		}

		if (id === Serverbound.movePosition || id === Serverbound.movePositionRotation) {
			self.x = reader.f64();
			self.y = reader.f64();
			self.z = reader.f64();
			self.placed = true;
		}

		if (id === Serverbound.moveRotation || id === Serverbound.movePositionRotation) {
			self.yaw = reader.f32();
			self.pitch = reader.f32();
		}

		if (id !== Serverbound.movePosition && id !== Serverbound.movePositionRotation && id !== Serverbound.moveRotation) return;

		self.onGround = (reader.u8() & 1) === 1;

		if (!self.placed) return;

		const entity = varInt(self.entityId);

		if (!self.spawned) {
			self.spawned = true;
			this.record(
				time,
				packet(
					Clientbound.addEntity,
					entity,
					self.uuid,
					varInt(PLAYER_ENTITY_TYPE),
					f64(self.x),
					f64(self.y),
					f64(self.z),
					Buffer.from([0]),
					angle(self.pitch),
					angle(self.yaw),
					angle(self.yaw),
					varInt(0),
				),
			);

			for (const data of self.pending.splice(0)) this.record(time, data);
		} else {
			this.record(
				time,
				packet(Clientbound.entityPositionSync, entity, f64(self.x), f64(self.y), f64(self.z), f64(0), f64(0), f64(0), f32(self.yaw), f32(self.pitch), Buffer.from([self.onGround ? 1 : 0])),
			);
		}

		this.record(time, packet(Clientbound.rotateHead, entity, angle(self.yaw)));
	}
}

const NAMES: ReadonlyMap<string, string> = new Map([
	["login 0x02", "login_success"],
	["configuration 0x03", "finish_configuration"],
	["configuration 0x07", "registry_data"],
	["configuration 0x0e", "select_known_packs"],
	["play 0x01", "add_entity"],
	["play 0x23", "entity_position_sync"],
	["play 0x2c", "level_chunk_with_light"],
	["play 0x30", "login"],
	["play 0x50", "respawn"],
	["play 0x51", "rotate_head"],
	["play 0x74", "start_configuration"],
]);

const hex = (id: number): string => `0x${id.toString(16).padStart(2, "0")}`;

/** Each record with the phase it was read in, following the clientbound phase changes. */
export const phases = (records: ReadonlyArray<ReplayRecord>): ReadonlyArray<{ readonly time: number; readonly phase: Phase; readonly id: number; readonly size: number }> => {
	let phase: Phase = "login";

	return records.map(({ time, packet: bytes }) => {
		const id = readVarInt(bytes, 0)?.[0] ?? -1;
		const read = { time, phase, id, size: bytes.length };

		if (phase === "login" && id === Clientbound.loginSuccess) phase = "configuration";
		else if (phase === "configuration" && id === Clientbound.finishConfiguration) phase = "play";
		else if (phase === "play" && id === Clientbound.startConfiguration) phase = "configuration";

		return read;
	});
};

const dump = (file: string) =>
	Effect.gen(function* () {
		const { metadata, records } = readMcpr(yield* Effect.promise(() => readFile(file)));
		const read = phases(records);
		const counts = new Map<string, { count: number; bytes: number }>();

		for (const each of read) {
			const key = `${each.phase} ${hex(each.id)}`;
			const count = counts.get(key) ?? { count: 0, bytes: 0 };
			count.count += 1;
			count.bytes += each.size;
			counts.set(key, count);
		}

		yield* Console.log(JSON.stringify(metadata));
		yield* Console.log(`${records.length} records over ${(metadata.duration / 1000).toFixed(1)} s`);
		yield* Console.log("first records:");

		for (const each of read.slice(0, 16)) yield* Console.log(`  ${each.time} ms ${each.phase} ${hex(each.id)} ${NAMES.get(`${each.phase} ${hex(each.id)}`) ?? ""}`);

		yield* Console.log("by phase and id (count, bytes):");

		for (const [key, count] of [...counts].toSorted((a, b) => b[1].count - a[1].count)) yield* Console.log(`  ${key} ${NAMES.get(key) ?? ""} ${count.count} ${count.bytes}`);
	});

const address = (text: string): ServerAddress => {
	const colon = text.lastIndexOf(":");

	return { host: text.slice(0, colon), port: Number(text.slice(colon + 1)) };
};

/** `out/PLAYER-STAMP.mcpr`, with a number added when two connections of one player start in the same second. */
const replayPath = (out: string, player: string, startedAt: Date): string => {
	const base = join(out, `${player.replaceAll(/[^A-Za-z0-9_]/g, "_")}-${stamp(startedAt)}`);
	let path = `${base}.mcpr`;

	for (let copy = 2; existsSync(path) || existsSync(`${path}.part`); copy += 1) path = `${base}-${copy}.mcpr`;

	return path;
};

interface Session {
	readonly client: Socket;
	readonly upstream: Socket;
	readonly done: Promise<void>;
}

const GENERATOR = "lamo replay-proxy";

/** Forwards one client to `backend` and records it to `out`; `done` settles when the replay is written. */
const session = (client: Socket, backend: ServerAddress, out: string): Session => {
	const startedAt = new Date();
	const peer = `${client.remoteAddress}:${client.remotePort}`;
	let writer: McprWriter | undefined;

	const recorder = new Recorder(startedAt.getTime(), (player) => {
		writer = new McprWriter(replayPath(out, player, startedAt), startedAt);

		return writer;
	});

	const upstream = createConnection({ host: backend.host, port: backend.port, noDelay: true });

	client.setNoDelay(true);
	client.pipe(upstream);
	upstream.pipe(client);
	client.on("data", (chunk: Buffer) => recorder.serverbound(chunk, Date.now()));
	upstream.on("data", (chunk: Buffer) => recorder.clientbound(chunk, Date.now()));

	const done = new Promise<void>((settle) => {
		let closed = 0;

		const close = () => {
			client.destroy();
			upstream.destroy();
			closed += 1;

			if (closed !== 2) return;

			if (recorder.stopped !== undefined && recorder.serverName !== "") console.log(`${peer} ${recorder.player ?? "-"}: recording stopped: ${recorder.stopped}`);

			if (writer === undefined) return settle();

			const path = writer.path;

			void writer
				.finish(recorder.metadata(startedAt.getTime(), GENERATOR))
				.then(
					() => console.log(`${recorder.player}: wrote ${path} (${recorder.records} packets)`),
					(error: Error) => console.log(`${recorder.player}: could not write ${path}: ${error.message}`),
				)
				.finally(settle);
		};

		client.once("close", close);
		upstream.once("close", close);
		client.on("error", () => client.destroy());
		upstream.on("error", (error) => {
			console.log(`backend ${backend.host}:${backend.port}: ${error.message}`);
			upstream.destroy();
		});
	});

	return { client, upstream, done };
};

const listening = (listen: ServerAddress, backend: ServerAddress, out: string) =>
	Effect.acquireRelease(
		Effect.callback<{ readonly server: Server; readonly sessions: Set<Session> }, Error>((resume) => {
			const sessions = new Set<Session>();

			const server = createServer((client) => {
				const each = session(client, backend, out);
				sessions.add(each);
				void each.done.then(() => sessions.delete(each));
			});

			server.once("error", (error) => resume(Effect.fail(error)));
			server.listen(listen.port, listen.host, () => resume(Effect.succeed({ server, sessions })));
		}),
		({ server, sessions }) =>
			Effect.promise(async () => {
				server.close();

				for (const each of sessions) each.client.destroy();

				await Promise.all([...sessions].map((each) => each.done));
			}),
	);

const serve = Command.make(
	"serve",
	{
		listen: Flag.String("listen").pipe(Flag.withDefault("127.0.0.1:25600"), Flag.withDescription("HOST:PORT the clients connect to")),
		backend: Flag.String("backend").pipe(Flag.optional, Flag.withDescription("HOST:PORT of the Paper server; default the set's")),
		out: Flag.String("out").pipe(Flag.withDefault("logs/replays"), Flag.withDescription("the directory for the .mcpr files")),
	},
	(flags) =>
		Effect.gen(function* () {
			const set = yield* (yield* Sets).selected;
			const backend = Option.match(flags.backend, { onNone: () => ({ host: set.serverHost, port: set.serverPort }), onSome: address });
			const out = resolve(flags.out);

			yield* Effect.promise(() => mkdir(out, { recursive: true }));
			yield* listening(address(flags.listen), backend, out).pipe(Effect.mapError((error) => fail("replay-proxy", error.message)));
			yield* Console.log(`replay-proxy: ${flags.listen} -> ${backend.host}:${backend.port}, replays in ${out}`);
			yield* Effect.never;
		}).pipe(Effect.scoped, Effect.provide(Sets.layer(CHECKOUT, process.env))),
).pipe(Command.withDescription("Forwards Minecraft 1.21.11 clients to the Paper server and writes each connection as a ReplayMod replay, PLAYER-STAMP.mcpr."));

const dumpCommand = Command.make("dump", { file: Argument.String("file") }, ({ file }) => dump(file)).pipe(
	Command.withDescription("Reads a .mcpr back: its metadata, the first records and the records by phase and packet id."),
);

if (import.meta.main) {
	const root = Command.make("replay-proxy", {}, () => Console.log("name a command: serve or dump (see --help)")).pipe(Command.withSubcommands([serve, dumpCommand]));

	runTool(Command.run(root, { version: "0.0.0" }));
}
