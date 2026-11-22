import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { ClientboundPhases, f32, f64, Frames, framePacket, packet, PROTOCOL, readVarInt, varInt } from "../src/mc-wire.ts";
import { type Connection, McprWriter, metaData, openReplay, type ReplayRecord } from "../src/mcpr.ts";
import { connectionFile, cutReplay, finishPart } from "../src/replay-cut.ts";
import { Recorder } from "../src/replay-proxy.ts";
import { Zip } from "../src/zip.ts";

const string = (text: string): Buffer => Buffer.concat([varInt(Buffer.byteLength(text)), Buffer.from(text)]);

/** `body` on the wire: its length first, and with compression (`threshold` 0 or more) a data length of 0 or the deflated packet. */
const wire = (body: Buffer, threshold: number): Buffer => {
	if (threshold < 0) return Buffer.concat([varInt(body.length), body]);

	const inner = body.length >= threshold ? Buffer.concat([varInt(body.length), deflateSync(body)]) : Buffer.concat([varInt(0), body]);

	return Buffer.concat([varInt(inner.length), inner]);
};

const UUID = Buffer.alloc(16, 0xab);

const DATE = Date.UTC(2026, 10, 22, 3, 4, 5);

const records = async (path: string): Promise<ReadonlyArray<ReplayRecord>> => {
	const read: Array<ReplayRecord> = [];

	for await (const record of (await openReplay(path)).records()) read.push({ time: record.time, packet: Buffer.from(record.packet) });

	return read;
};

/** A finished replay of `rows` (time, packet) for player lamo, connected at DATE (or `date`). */
const replay = async (path: string, rows: ReadonlyArray<readonly [number, Buffer]>, date = DATE): Promise<Connection> => {
	const connection = { date, player: "lamo", serverName: "localhost:25565" };
	const writer = new McprWriter(path, connection);
	const phases = new ClientboundPhases();

	for (const [time, bytes] of rows) {
		phases.read(bytes);
		writer.record(time, bytes);
	}

	await writer.finish(metaData(connection, phases, rows.at(-1)?.[0] ?? 0));

	return connection;
};

test("VarInts read back, negatives as five bytes, and a cut one reads as nothing yet", () => {
	for (const value of [0, 1, 127, 128, 255, 25565, 2_097_151, 2_147_483_647, -1, -2_147_483_648]) expect(readVarInt(varInt(value), 0)).toEqual([value, varInt(value).length]);

	expect(varInt(-1).length).toBe(5);
	expect(readVarInt(Buffer.from([0x80, 0x80]), 0)).toBeUndefined();
	expect(() => readVarInt(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), 0)).toThrow();
});

test("frames split at any byte read the same, small packets stay raw and large ones inflate", () => {
	const small = packet(0x2b, Buffer.alloc(8, 7));
	const large = packet(0x2c, Buffer.alloc(3000, 1));
	const stream = Buffer.concat([wire(small, 256), wire(large, 256), wire(small, 256)]);

	for (const step of [1, 7, 1000, stream.length]) {
		const frames = new Frames();
		const read: Array<Buffer> = [];

		for (let at = 0; at < stream.length; at += step) read.push(...frames.push(stream.subarray(at, at + step)).map((each) => framePacket(each, 256)));

		expect(read).toEqual([small, large, small]);
	}

	expect(framePacket(wire(small, -1).subarray(1), -1)).toEqual(small);
});

test("a .mcpr holds connection.json, the records, metaData.json and the recording's CRC as a zip, and reads back in order", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mcpr-"));
	const path = join(dir, "lamo-test.mcpr");
	const rows = [[0, packet(0x02, UUID, string("lamo"), varInt(0))] as const, [250, packet(0x2c, Buffer.alloc(100_000, 2))] as const];
	const connection = await replay(path, rows);

	expect(await readdir(dir)).toEqual(["lamo-test.mcpr"]);

	const zip = Zip.read(await readFile(path));

	expect(zip.names).toEqual(["connection.json", "recording.tmcpr", "metaData.json", "recording.tmcpr.crc32"]);
	expect(zip.file("recording.tmcpr.crc32").toString()).toBe(String(crc32(zip.file("recording.tmcpr"))));
	expect(JSON.parse(zip.file("metaData.json").toString())).toMatchObject({ date: DATE, duration: 250, fileFormatVersion: 14, protocol: PROTOCOL, players: ["abababab-abab-abab-abab-abababababab"] });
	expect((await openReplay(path)).connection).toEqual(connection);
	expect(await records(path)).toEqual(rows.map(([time, bytes]) => ({ time, packet: bytes })));
});

test("a session is recorded from Login Success, without Set Compression, and the player is added where it says it moved", () => {
	const recorded: Array<Buffer> = [];
	const begun: Array<string> = [];

	const recorder = new Recorder(1000, (player) => {
		begun.push(player);

		return { record: (_time, bytes) => recorded.push(Buffer.from(bytes)) };
	});

	let now = 1000;
	const toServer = (body: Buffer, threshold = 256) => recorder.serverbound(wire(body, threshold), (now += 10));
	const toClient = (body: Buffer, threshold = 256) => recorder.clientbound(wire(body, threshold), (now += 10));

	toServer(packet(0x00, varInt(PROTOCOL), string("127.0.0.1"), Buffer.from([0x63, 0xdd]), varInt(2)), -1);
	toServer(packet(0x00, string("lamo"), UUID), -1);
	toClient(packet(0x03, varInt(256)), -1);
	toClient(packet(0x02, UUID, string("lamo"), varInt(0)));
	toServer(packet(0x03));
	toClient(packet(0x07, Buffer.alloc(400, 3)));
	toClient(packet(0x03));
	toServer(packet(0x03));
	toClient(packet(0x30, Buffer.from([0, 0, 0, 42]), Buffer.alloc(30)));
	toClient(packet(0x61, varInt(42), Buffer.from([0xff])));
	toServer(packet(0x1f, f32(90), f32(0), Buffer.from([1])));
	toServer(packet(0x1e, f64(1.5), f64(64), f64(-2.5), f32(90), f32(10), Buffer.from([1])));
	toServer(packet(0x1d, f64(2.5), f64(64), f64(-2.5), Buffer.from([0])));

	expect(begun).toEqual(["lamo"]);
	expect(recorder.stopped).toBeUndefined();
	expect(recorder.serverName).toBe("127.0.0.1:25565");
	expect(recorded.map((each) => readVarInt(each, 0)?.[0])).toEqual([0x02, 0x07, 0x03, 0x30, 0x61, 0x01, 0x61, 0x51, 0x23, 0x51]);
	expect(recorded[5]).toEqual(packet(0x01, varInt(42), UUID, varInt(155), f64(1.5), f64(64), f64(-2.5), Buffer.from([0, 7, 64, 64]), varInt(0)));
	expect([recorder.phases.phase, recorder.phases.entityId, recorder.lastTime]).toEqual(["play", 42, 130]);
});

test("a status ping is forwarded and not recorded", () => {
	const recorder = new Recorder(0, () => ({ record: () => expect.unreachable() }));

	recorder.serverbound(wire(packet(0x00, varInt(PROTOCOL), string("localhost"), Buffer.from([0x63, 0xdd]), varInt(1)), -1), 0);
	recorder.clientbound(wire(packet(0x00, string("{}")), -1), 0);

	expect(recorder.stopped).toBe("not a login");
});

/** A connection: header (login, configuration, play Login), first chunks at 100, play before the run, a player joining at 1500, the run's Respawn at 3000, play to 9000. */
const CONNECTION_ROWS: ReadonlyArray<readonly [number, Buffer]> = [
	[0, packet(0x02, UUID, string("lamo"), varInt(0))],
	[10, packet(0x07, Buffer.alloc(40, 3))],
	[20, packet(0x03)],
	[30, packet(0x30, Buffer.from([0, 0, 0, 42]), Buffer.alloc(30))],
	[40, packet(0x44, Buffer.from([0x01]), Buffer.alloc(20, 1))],
	[100, packet(0x0c)],
	[1000, packet(0x2c, Buffer.alloc(50, 4))],
	[1500, packet(0x44, Buffer.from([0x09]), Buffer.alloc(20, 2))],
	[1600, packet(0x44, Buffer.from([0x10]), Buffer.alloc(20, 3))],
	[3000, packet(0x50, Buffer.alloc(20, 5))],
	[3500, packet(0x2c, Buffer.alloc(50, 6))],
	[4000, packet(0x01, Buffer.alloc(10, 7))],
	[9000, packet(0x2c, Buffer.alloc(50, 8))],
];

const cutOf = async (window: { readonly start: number; readonly end: number }) => {
	const dir = await mkdtemp(join(tmpdir(), "cut-"));

	await replay(join(dir, "lamo-1.mcpr"), CONNECTION_ROWS);

	const written = await cutReplay(join(dir, "lamo-1.mcpr"), window, join(dir, "run.mcpr"));

	const meta = JSON.parse(
		Zip.read(await readFile(join(dir, "run.mcpr")))
			.file("metaData.json")
			.toString(),
	);

	return { written, meta, rows: (await records(join(dir, "run.mcpr"))).map(({ time, packet: bytes }) => [time, bytes] as const) };
};

test("a run's cut is the header, the player joins left out, then the run from its Respawn, with times from the window's start", async () => {
	const { written, meta, rows } = await cutOf({ start: DATE + 2000, end: DATE + 5000 });
	const source = rows.map(([time, bytes]) => [time, CONNECTION_ROWS.findIndex(([, each]) => each.equals(bytes))]);

	expect(source).toEqual([
		[0, 0],
		[0, 1],
		[0, 2],
		[0, 3],
		[0, 4],
		[0, 7],
		[1000, 9],
		[1500, 10],
		[2000, 11],
	]);
	expect(written).toEqual({ records: 9, duration: 2000 });
	expect(meta).toMatchObject({ date: DATE + 2000, duration: 2000, selfId: 42 });
});

test("without a Respawn in the window, the cut starts at the window's start", async () => {
	const { rows } = await cutOf({ start: DATE + 500, end: DATE + 1200 });

	expect(rows.map(([time, bytes]) => [time, readVarInt(bytes, 0)?.[0]])).toEqual([
		[0, 0x02],
		[0, 0x07],
		[0, 0x03],
		[0, 0x30],
		[0, 0x44],
		[500, 0x2c],
	]);
});

test("a player's connection file is the latest that began by the window's end, open or finished; a .part left behind is finished", async () => {
	const dir = await mkdtemp(join(tmpdir(), "spool-"));

	await replay(join(dir, "lamo-a.mcpr"), CONNECTION_ROWS, DATE - 60_000);
	await replay(join(dir, "lamo-later.mcpr"), CONNECTION_ROWS, DATE + 60_000);
	await writeFile(join(dir, "lamo-old.mcpr"), "not ours");

	const open = new McprWriter(join(dir, "lamo-b.mcpr"), { date: DATE, player: "lamo", serverName: "localhost:25565" });

	for (const [time, bytes] of CONNECTION_ROWS) open.record(time, bytes);

	await Bun.sleep(1200);

	expect((await connectionFile(dir, "lamo", { start: DATE + 1000, end: DATE + 5000 }))?.path).toBe(join(dir, "lamo-b.mcpr.part"));
	expect(await connectionFile(dir, "lamo_b", { start: DATE, end: DATE + 5000 })).toBeUndefined();
	expect(await finishPart(join(dir, "lamo-b.mcpr.part"))).toEqual({ records: CONNECTION_ROWS.length, duration: 9000 });
	expect((await records(join(dir, "lamo-b.mcpr"))).length).toBe(CONNECTION_ROWS.length);

	await open.abandon();
});
