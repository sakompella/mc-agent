import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { stamp } from "./local-time.ts";
import { angle, Clientbound, ClientboundPhases, f32, f64, Frames, framePacket, MC_VERSION, packet, PacketReader, PROTOCOL, Serverbound, varInt } from "./mc-wire.ts";
import { type Connection, McprWriter, metaData, openReplay } from "./mcpr.ts";
import { finishPart } from "./replay-cut.ts";
import { replaySpool, type ServerAddress, Sets } from "./site.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

/** `minecraft:player` in the entity type registry of 1.21.11. */
const PLAYER_ENTITY_TYPE = 155;

/** The handshake's next state for a login, and for a login after a transfer. */
const LOGIN_INTENTS = new Set([2, 3]);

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
	readonly phases = new ClientboundPhases();
	private readonly toClient = new Frames();
	private readonly toServer = new Frames();
	private threshold = -1;
	private serverPhase: "handshake" | "login" | "configuration" | "play" = "handshake";
	private recording: Recording | undefined;
	private self: Self | undefined;
	/** Why parsing stopped: a status request, another protocol or a packet that did not read. A login was being recorded when `serverName` is set. */
	stopped: string | undefined;
	player: string | undefined;
	serverName = "";
	records = 0;
	lastTime = 0;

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
		const { phase, id } = this.phases.read(bytes);

		if (phase === "login" && id === Clientbound.loginCompression) {
			const reader = new PacketReader(bytes);
			reader.varInt();
			this.threshold = reader.varInt();

			return;
		}

		if (phase === "play" && id === Clientbound.login) {
			this.self = { entityId: this.phases.entityId, uuid: this.phases.uuid, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, onGround: false, placed: false, spawned: false, pending: [] };
		} else if (phase === "play" && id === Clientbound.respawn && this.self !== undefined) {
			this.self.placed = false;
			this.self.spawned = false;
		} else if (phase === "play" && id === Clientbound.setEntityData && this.self !== undefined && !this.self.spawned) {
			const reader = new PacketReader(bytes);
			reader.varInt();

			if (reader.varInt() === this.self.entityId) this.self.pending.push(Buffer.from(bytes));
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
		} else if (this.self !== undefined && this.phases.phase === "play") {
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

const hex = (id: number): string => `0x${id.toString(16).padStart(2, "0")}`;

const dump = (file: string) =>
	Effect.gen(function* () {
		const { connection, records } = yield* Effect.promise(() => openReplay(file));
		const phases = new ClientboundPhases();
		const counts = new Map<string, { count: number; bytes: number }>();
		const first: Array<string> = [];
		let total = 0;
		let last = 0;

		yield* Effect.promise(async () => {
			for await (const { time, packet: bytes } of records()) {
				const { phase, id } = phases.read(bytes);
				const key = `${phase} ${hex(id)}`;
				const count = counts.get(key) ?? { count: 0, bytes: 0 };
				count.count += 1;
				count.bytes += bytes.length;
				counts.set(key, count);
				total += 1;
				last = time;

				if (first.length < 16) first.push(`  ${time} ms ${key}`);
			}
		});

		yield* Console.log(JSON.stringify(connection));
		yield* Console.log(`${total} records over ${(last / 1000).toFixed(1)} s; player entity ${phases.entityId}, ${phases.uuidText}`);
		yield* Console.log(["first records:", ...first].join("\n"));
		yield* Console.log("by phase and id (count, bytes):");

		for (const [key, count] of [...counts].toSorted((a, b) => b[1].count - a[1].count)) yield* Console.log(`  ${key} ${count.count} ${count.bytes}`);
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

/** Forwards one client to `backend` and records it to `out`; `done` settles when the replay is written. */
const session = (client: Socket, backend: ServerAddress, out: string): Session => {
	const startedAt = new Date();
	const peer = `${client.remoteAddress}:${client.remotePort}`;
	let opened: { readonly writer: McprWriter; readonly connection: Connection } | undefined;

	const recorder = new Recorder(startedAt.getTime(), (player) => {
		const connection = { date: startedAt.getTime(), player, serverName: recorder.serverName };
		const writer = new McprWriter(replayPath(out, player, startedAt), connection);
		opened = { writer, connection };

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

			if (opened === undefined) return settle();

			const { writer, connection } = opened;

			void writer
				.finish(metaData(connection, recorder.phases, recorder.lastTime))
				.then(
					() => console.log(`${connection.player}: wrote ${writer.path} (${recorder.records} packets)`),
					(error: Error) => console.log(`${connection.player}: could not write ${writer.path}: ${error.message}`),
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

/** Finishes the `.part` files a killed proxy left in `out`; one that does not read is removed. */
const finishLeftovers = (out: string) =>
	Effect.promise(async () => {
		for (const name of (await readdir(out)).filter((each) => each.endsWith(".mcpr.part"))) {
			const part = join(out, name);

			const finished = await finishPart(part).then(
				(written) => (written === undefined ? "removed: no records" : `finished: ${written.records} records`),
				(error: Error) => `removed: ${error.message}`,
			);

			console.log(`${part}: ${finished}`);
		}
	});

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
		listen: Flag.String("listen").pipe(Flag.optional, Flag.withDescription("HOST:PORT the clients connect to; default the set's server address when it has MC_REPLAY_PORT, else 127.0.0.1:25600")),
		backend: Flag.String("backend").pipe(Flag.optional, Flag.withDescription("HOST:PORT of the Paper server; default the set's host at MC_REPLAY_PORT, else at its server port")),
		out: Flag.String("out").pipe(Flag.optional, Flag.withDescription("the directory for the .mcpr files; default the set's replay spool, MC_SERVER_DIR/replays")),
	},
	(flags) =>
		Effect.gen(function* () {
			const set = yield* (yield* Sets).selected;
			const internal = set.replayPort ?? set.serverPort;

			const listen = Option.match(flags.listen, {
				onNone: () => (set.replayPort === undefined ? { host: "127.0.0.1", port: 25_600 } : { host: set.serverHost, port: set.serverPort }),
				onSome: address,
			});

			const backend = Option.match(flags.backend, { onNone: () => ({ host: set.serverHost, port: internal }), onSome: address });
			const out = resolve(Option.getOrElse(flags.out, () => replaySpool(CHECKOUT, set)));

			yield* Effect.promise(() => mkdir(out, { recursive: true }));
			yield* finishLeftovers(out);
			yield* listening(listen, backend, out).pipe(Effect.mapError((error) => fail("replay-proxy", error.message)));
			yield* Console.log(`replay-proxy: ${listen.host}:${listen.port} -> ${backend.host}:${backend.port}, replays in ${out}`);
			yield* Effect.never;
		}).pipe(Effect.scoped, Effect.provide(Sets.layer(CHECKOUT, process.env))),
).pipe(Command.withDescription("Forwards Minecraft 1.21.11 clients to the Paper server and writes each connection as a ReplayMod replay, PLAYER-STAMP.mcpr."));

const dumpCommand = Command.make("dump", { file: Argument.String("file") }, ({ file }) => dump(file)).pipe(
	Command.withDescription("Reads a .mcpr or .mcpr.part back: its connection, the first records and the records by phase and packet id."),
);

if (import.meta.main) {
	const root = Command.make("replay-proxy", {}, () => Console.log("name a command: serve or dump (see --help)")).pipe(Command.withSubcommands([serve, dumpCommand]));

	runTool(Command.run(root, { version: "0.0.0" }));
}
