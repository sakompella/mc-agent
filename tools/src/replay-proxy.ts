import { appendFileSync, existsSync } from "node:fs";
import { appendFile, mkdir, readdir, stat } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { isoLocal, stamp } from "./local-time.ts";
import { ClientboundPhases } from "./mc-wire.ts";
import { type Connection, McprWriter, metaData, openReplay } from "./mcpr.ts";
import { clicksPath, type ConnectionHeader, finishPart } from "./replay-cut.ts";
import { Recorder, type Recording } from "./replay-recorder.ts";
import { replaySpool, type ServerAddress, Sets } from "./site.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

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

/** When a connection's replay starts its next part: a part this old (ms) or holding this many bytes of records ends at the next Respawn. */
export interface Rotation {
	readonly ageMs: number;
	readonly rawBytes: number;
}

/**
 * One connection's replay, written as parts. Once a part is older than `rotation.ageMs` or holds `rotation.rawBytes` of records, the next Respawn ends it and
 * starts the next part, which opens with the connection's header and player list changes (`ConnectionHeader`) at its time 0. A Respawn resets the client's
 * world, so each part stands alone and `cutReplay` reads a window across parts. Parts change only at a Respawn: a connection with none stays in one part, up to the zip's 4 GiB.
 */
export class RotatingReplay implements Recording {
	readonly paths: Array<string> = [];
	/** Each ended part, as why it could not be written or undefined. */
	private readonly ended: Array<Promise<string | undefined>> = [];
	private writer: McprWriter;
	private offset = 0;
	private size = 0;
	private last = 0;

	constructor(
		private readonly out: string,
		private connection: Connection,
		private readonly rotation: Rotation,
		private readonly header: ConnectionHeader,
		private readonly phases: ClientboundPhases,
	) {
		this.writer = this.open();
	}

	record(time: number, packet: Buffer): void {
		this.last = time - this.offset;
		this.size += 8 + packet.length;
		this.writer.record(this.last, packet);
	}

	/** Appends the click to the sidecar of the part being written, `PLAYER-STAMP.clicks.jsonl`, on the part's clock. */
	click(time: number, name: string, packet: Buffer): void {
		appendFileSync(clicksPath(this.writer.path), `${JSON.stringify({ time: time - this.offset, packet: name, data: packet.toString("base64") })}\n`);
	}

	respawn(time: number): void {
		if (time - this.offset < this.rotation.ageMs && this.size < this.rotation.rawBytes) return;

		this.end();
		this.connection = { ...this.connection, date: this.connection.start + time, part: this.connection.part + 1 };
		this.offset = time;
		this.size = 0;
		this.writer = this.open();

		for (const packet of this.header.packets) this.record(time, packet);
	}

	/** Ends the open part; fails naming each part that could not be written, once every part has ended. */
	async finish(): Promise<void> {
		this.end();

		const failures = (await Promise.all(this.ended)).filter((failure) => failure !== undefined);

		if (failures.length > 0) throw new Error(failures.join("; "));
	}

	private end(): void {
		const { path } = this.writer;

		this.ended.push(
			this.writer.finish(metaData(this.connection, this.phases, this.last)).then(
				() => undefined,
				(error: Error) => `${path}: ${error.message}`,
			),
		);
	}

	private open(): McprWriter {
		const writer = new McprWriter(replayPath(this.out, this.connection.player, new Date(this.connection.date)), this.connection);
		this.paths.push(writer.path);

		return writer;
	}
}

interface Session {
	readonly client: Socket;
	readonly upstream: Socket;
	readonly done: Promise<void>;
}

/** Forwards one client to `backend` and records it to `out`; `done` settles when its replay is written. */
const session = (client: Socket, backend: ServerAddress, out: string, rotation: Rotation): Session => {
	const start = Date.now();
	const peer = `${client.remoteAddress}:${client.remotePort}`;
	let replay: RotatingReplay | undefined;

	const recorder = new Recorder(start, (player) => {
		replay = new RotatingReplay(out, { date: start, player, serverName: recorder.serverName, start, part: 0 }, rotation, recorder.header, recorder.phases);

		return replay;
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

			if (replay === undefined) return settle();

			const { paths } = replay;

			void replay
				.finish()
				.then(
					() => console.log(`${recorder.player}: wrote ${paths.join(", ")} (${recorder.records} packets)`),
					(error: Error) => console.log(`${recorder.player}: of ${paths.join(", ")}, could not write ${error.message}`),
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

export const USAGE = "usage.jsonl";

/** Appends a line to `out/usage.jsonl`: the local date, the time and the bytes and number of the replay files in `out`, open ones included. Nothing is ever deleted from a spool. */
export const logUsage = async (out: string, now: Date): Promise<{ readonly date: string; readonly at: string; readonly bytes: number; readonly files: number }> => {
	const names = (await readdir(out)).filter((name) => name.endsWith(".mcpr") || name.endsWith(".mcpr.part"));
	const sizes = await Promise.all(names.map(async (name) => (await stat(join(out, name))).size));
	const line = { date: isoLocal(now).slice(0, 10), at: now.toISOString(), bytes: sizes.reduce((sum, size) => sum + size, 0), files: names.length };

	await appendFile(join(out, USAGE), `${JSON.stringify(line)}\n`);

	return line;
};

/** How often the proxy checks whether the day changed, to log the spool's use once a day. */
const USAGE_CHECK_MS = 10 * 60 * 1000;

/** Finishes the `.part` files a killed proxy left in `out`, or their `.old` copies; one that cannot be finished stays. */
const finishLeftovers = (out: string) =>
	Effect.promise(async () => {
		const names = (await readdir(out)).flatMap((name) => /^.+\.mcpr\.part(?=(\.old)?$)/.exec(name)?.[0] ?? []);

		for (const name of new Set(names)) {
			const part = join(out, name);

			const finished = await finishPart(part).then(
				(written) => (written === undefined ? "removed: no records" : `finished: ${written.records} records`),
				(error: Error) => `kept, not finished: ${error.message}`,
			);

			console.log(`${part}: ${finished}`);
		}
	});

const listening = (listen: ServerAddress, backend: ServerAddress, out: string, rotation: Rotation) =>
	Effect.acquireRelease(
		Effect.callback<{ readonly server: Server; readonly sessions: Set<Session>; readonly usage: ReturnType<typeof setInterval> }, Error>((resume) => {
			const sessions = new Set<Session>();
			let day = isoLocal(new Date()).slice(0, 10);

			const usage = setInterval(() => {
				const now = new Date();

				if (isoLocal(now).slice(0, 10) === day) return;

				day = isoLocal(now).slice(0, 10);
				void logUsage(out, now).catch((error: Error) => console.log(`${out}/${USAGE}: ${error.message}`));
			}, USAGE_CHECK_MS);

			const server = createServer((client) => {
				const each = session(client, backend, out, rotation);
				sessions.add(each);
				void each.done.then(() => sessions.delete(each));
			});

			server.once("error", (error) => {
				clearInterval(usage);
				resume(Effect.fail(error));
			});
			server.listen(listen.port, listen.host, () => resume(Effect.succeed({ server, sessions, usage })));
		}),
		({ server, sessions, usage }) =>
			Effect.promise(async () => {
				clearInterval(usage);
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
		rotateHours: Flag.Finite("rotate-hours").pipe(Flag.withDefault(6), Flag.withDescription("a connection's part this old ends at the next Respawn")),
		rotateGib: Flag.Finite("rotate-gib").pipe(Flag.withDefault(2), Flag.withDescription("a part holding this many GiB of records (uncompressed) ends at the next Respawn")),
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
			yield* Effect.promise(() => logUsage(out, new Date()));
			yield* listening(listen, backend, out, { ageMs: flags.rotateHours * 3_600_000, rawBytes: flags.rotateGib * 2 ** 30 }).pipe(Effect.mapError((error) => fail("replay-proxy", error.message)));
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
