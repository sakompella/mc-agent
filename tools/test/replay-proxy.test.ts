import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseJson } from "@lamo/core/python-json";
import { crc32, deflateSync } from "node:zlib";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { ClientboundPhases, f32, f64, Frames, framePacket, packet, PROTOCOL, readVarInt, varInt } from "../src/mc-wire.ts";
import { type Connection, McprWriter, metaData, openReplay, type ReplayRecord } from "../src/mcpr.ts";
import { ConnectionHeader, connectionFiles, cutReplay, finishPart } from "../src/replay-cut.ts";
import { logUsage, RotatingReplay } from "../src/replay-proxy.ts";
import { Recorder } from "../src/replay-recorder.ts";
import { Zip } from "../src/zip.ts";

const string = (text: string): Buffer => Buffer.concat([varInt(Buffer.byteLength(text)), Buffer.from(text)]);

/** `body` on the wire: its length first, and with compression (`threshold` 0 or more) a data length of 0 or the deflated packet. */
const wire = (body: Buffer, threshold: number): Buffer => {
	if (threshold < 0) return Buffer.concat([varInt(body.length), body]);

	const inner = body.length >= threshold ? Buffer.concat([varInt(body.length), deflateSync(body)]) : Buffer.concat([varInt(0), body]);

	return Buffer.concat([varInt(inner.length), inner]);
};

const UUID = Buffer.alloc(16, 0xab);

/** Captured from lamo's client (1.21.11): the hotbar's second slot selected, and a left click on inventory slot 9 that picks up a diamond chestplate. */
const HELD_SLOT_1 = Buffer.from("340001", "hex");

const CLICK_SLOT_9 = Buffer.from("11000b000900000100090001cb07010000", "hex");

const DATE = Date.UTC(2026, 10, 22, 3, 4, 5);

const records = async (path: string): Promise<ReadonlyArray<ReplayRecord>> => {
	const read: Array<ReplayRecord> = [];

	for await (const record of (await openReplay(path)).records()) read.push({ time: record.time, packet: Buffer.from(record.packet) });

	return read;
};

/** A finished replay of `rows` (time, packet) for player lamo, connected at DATE (or `date`). */
const replay = async (path: string, rows: ReadonlyArray<readonly [number, Buffer]>, date = DATE): Promise<Connection> => {
	const connection = { date, player: "lamo", serverName: "localhost:25565", start: date, part: 0 };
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

		return { record: (_time, bytes) => void recorded.push(Buffer.from(bytes)), respawn: () => undefined, click: () => undefined };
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

test("a length no packet has, negative or over 21 bits, stops the recording instead of looping or buffering for it", () => {
	const lengths = [varInt(-5), varInt(-1), varInt(2_097_152), varInt(2_147_483_647)];

	for (const length of lengths) {
		const recorder = new Recorder(0, () => expect.unreachable());

		recorder.serverbound(Buffer.concat([length, Buffer.alloc(8)]), 0);

		expect(recorder.stopped).toContain("a packet of");
	}
});

test("a frame that inflates past the length it names, or names more than a packet may hold, does not read", () => {
	expect(() => framePacket(Buffer.concat([varInt(10), deflateSync(Buffer.alloc(1_000_000))]), 0)).toThrow();
	expect(() => framePacket(Buffer.concat([varInt(8_388_609), deflateSync(Buffer.alloc(8_388_609))]), 0)).toThrow("8388609");
	expect(() => framePacket(Buffer.concat([varInt(-1), deflateSync(Buffer.alloc(1))]), 0)).toThrow("-1");
});

test("any bytes, cut anywhere, frame as far as they read or are refused, and never hold more than one packet back", () => {
	hegel.test((tc) => {
		const frames = new Frames();
		const chunks = tc.draw(gs.arrays(gs.binary({ maxSize: 12 }), { maxSize: 12 }));
		let taken = 0;

		try {
			for (const chunk of chunks) for (const frame of frames.push(Buffer.from(chunk))) taken += frame.length + varInt(frame.length).length;
		} catch (error) {
			expect(String(error)).toMatch(/a packet of|longer than 5 bytes/);
		}

		expect(taken).toBeLessThanOrEqual(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
	});
}, 60_000);

test("a status ping is forwarded and not recorded", () => {
	const recorder = new Recorder(0, () => ({ record: () => expect.unreachable(), respawn: () => expect.unreachable(), click: () => expect.unreachable() }));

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

	const written = await cutReplay([join(dir, "lamo-1.mcpr")], window, join(dir, "run.mcpr"));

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

test("an open .part reads up to its last flush, and one left behind is finished", async () => {
	const dir = await mkdtemp(join(tmpdir(), "spool-"));
	const open = new McprWriter(join(dir, "lamo-b.mcpr"), { date: DATE, player: "lamo", serverName: "localhost:25565", start: DATE, part: 0 });

	for (const [time, bytes] of CONNECTION_ROWS) open.record(time, bytes);

	await Bun.sleep(1200);

	expect((await records(join(dir, "lamo-b.mcpr.part"))).length).toBe(CONNECTION_ROWS.length);
	expect(await finishPart(join(dir, "lamo-b.mcpr.part"))).toEqual({ records: CONNECTION_ROWS.length, duration: 9000 });
	expect((await records(join(dir, "lamo-b.mcpr"))).length).toBe(CONNECTION_ROWS.length);

	await open.abandon();
});

test("a replay that cannot be written fails its finish and nothing else, whether its file breaks while open or between parts", async () => {
	const connection = { date: DATE, player: "lamo", serverName: "localhost:25565", start: DATE, part: 0 };
	const gone = join(await mkdtemp(join(tmpdir(), "gone-")), "no-such-directory");
	const writer = new McprWriter(join(gone, "lamo.mcpr"), connection);

	await Bun.sleep(50);
	expect(() => writer.record(0, packet(0x2c))).toThrow("ENOENT");
	await expect(writer.finish(metaData(connection, new ClientboundPhases(), 0))).rejects.toThrow("ENOENT");

	const rotating = new RotatingReplay(gone, connection, { ageMs: 0, rawBytes: 0 }, new ConnectionHeader(), new ClientboundPhases());

	rotating.respawn(10);
	await Bun.sleep(50);

	const failure = await rotating.finish().then(
		() => "",
		(error: Error) => error.message,
	);

	for (const path of rotating.paths) expect(failure).toContain(path);
});

test("a .part that could not be finished stays for the next start, which prefers the whole copy an interrupted finish left", async () => {
	const dir = await mkdtemp(join(tmpdir(), "left-"));
	const part = join(dir, "lamo-c.mcpr.part");

	await replay(join(dir, "whole.mcpr"), CONNECTION_ROWS);
	await writeFile(part, "not a replay");
	await expect(finishPart(part)).rejects.toThrow();
	expect(await readFile(part, "utf8")).toBe("not a replay");

	await rename(join(dir, "whole.mcpr"), `${part}.old`);
	expect(await finishPart(part)).toEqual({ records: CONNECTION_ROWS.length, duration: 9000 });
	expect((await records(join(dir, "lamo-c.mcpr"))).length).toBe(CONNECTION_ROWS.length);
	expect((await readdir(dir)).toSorted()).toEqual(["lamo-c.mcpr"]);
});

test("a long connection goes on in a new part at the next Respawn, and a run's cut reads across the parts; GUI clicks go to each part's sidecar and into the cut on its clock", async () => {
	const dir = await mkdtemp(join(tmpdir(), "parts-"));
	let replay: RotatingReplay | undefined;

	const recorder = new Recorder(DATE, (player) => {
		replay = new RotatingReplay(dir, { date: DATE, player, serverName: "localhost:25565", start: DATE, part: 0 }, { ageMs: 5000, rawBytes: 2 ** 30 }, recorder.header, recorder.phases);

		return replay;
	});

	const toServer = (at: number, body: Buffer) => recorder.serverbound(wire(body, -1), DATE + at);
	const toClient = (at: number, body: Buffer) => recorder.clientbound(wire(body, -1), DATE + at);

	toServer(0, packet(0x00, varInt(PROTOCOL), string("localhost"), Buffer.from([0x63, 0xdd]), varInt(2)));
	toServer(0, packet(0x00, string("lamo"), UUID));
	toClient(10, packet(0x02, UUID, string("lamo"), varInt(0)));
	toServer(10, packet(0x03));
	toClient(20, packet(0x07, Buffer.alloc(40, 3)));
	toClient(20, packet(0x03));
	toServer(20, packet(0x03));
	toClient(30, packet(0x30, Buffer.from([0, 0, 0, 42]), Buffer.alloc(30)));
	toClient(40, packet(0x44, Buffer.from([0x01]), Buffer.alloc(20, 1)));
	toClient(100, packet(0x0c));
	toClient(1000, packet(0x2c, Buffer.alloc(50, 4)));
	toClient(2000, packet(0x50, Buffer.alloc(20, 5)));
	toServer(1800, HELD_SLOT_1);
	toServer(2200, CLICK_SLOT_9);
	toServer(2300, packet(0x28, varInt(0), Buffer.alloc(8), Buffer.from([1]), varInt(5)));
	toClient(2500, packet(0x2c, Buffer.alloc(50, 6)));
	toClient(3000, packet(0x44, Buffer.from([0x01]), Buffer.alloc(20, 2)));
	toClient(6000, packet(0x50, Buffer.alloc(20, 7)));
	toServer(6200, packet(0x28, varInt(6), Buffer.alloc(8), Buffer.from([0]), varInt(0)));
	toClient(6500, packet(0x2c, Buffer.alloc(50, 8)));
	toServer(7500, packet(0x12, varInt(0)));
	toClient(8000, packet(0x50, Buffer.alloc(20, 9)));
	await replay?.finish();

	const parts = replay?.paths ?? [];
	const ids = (rows: ReadonlyArray<ReplayRecord>) => rows.map(({ time, packet: bytes }) => [time, readVarInt(bytes, 0)?.[0]]);

	expect(parts.length).toBe(2);
	expect((await openReplay(parts[1] ?? "")).connection).toMatchObject({ date: DATE + 6000, start: DATE, part: 1 });
	expect(ids(await records(parts[1] ?? ""))).toEqual([
		[0, 0x02],
		[0, 0x07],
		[0, 0x03],
		[0, 0x30],
		[0, 0x44],
		[0, 0x44],
		[0, 0x50],
		[500, 0x2c],
		[2000, 0x50],
	]);

	const window = { start: DATE + 1500, end: DATE + 7000 };
	const { sources, leftOut } = await connectionFiles(dir, "lamo", window);

	expect(sources).toEqual(parts);
	expect(leftOut).toEqual([]);
	expect(await cutReplay(sources, window, join(dir, "run.mcpr"))).toEqual({ records: 10, duration: 5000 });
	expect(ids(await records(join(dir, "run.mcpr")))).toEqual([
		[0, 0x02],
		[0, 0x07],
		[0, 0x03],
		[0, 0x30],
		[0, 0x44],
		[500, 0x50],
		[1000, 0x2c],
		[1500, 0x44],
		[4500, 0x50],
		[5000, 0x2c],
	]);
	const clicks = (lines: string) => lines.split("\n").flatMap((line) => (line === "" ? [] : [parseJson(line)]));
	const click = (time: number, name: string, bytes: Buffer) => ({ time, packet: name, data: bytes.toString("base64") });
	const drop = packet(0x28, varInt(6), Buffer.alloc(8), Buffer.from([0]), varInt(0));

	expect(clicks(await readFile(join(dir, `${basename(parts[0] ?? "", ".mcpr")}.clicks.jsonl`), "utf8"))).toEqual([
		click(1800, "held_item_slot", HELD_SLOT_1),
		click(2200, "window_click", CLICK_SLOT_9),
	]);
	expect(clicks(await readFile(join(dir, `${basename(parts[1] ?? "", ".mcpr")}.clicks.jsonl`), "utf8"))).toEqual([click(200, "block_dig", drop), click(1500, "close_window", packet(0x12, varInt(0)))]);
	expect(
		clicks(
			Zip.read(await readFile(join(dir, "run.mcpr")))
				.file("clicks.jsonl")
				.toString(),
		),
	).toEqual([click(700, "window_click", CLICK_SLOT_9), click(4700, "block_dig", drop)]);
	expect(await connectionFiles(dir, "lamo", { start: DATE + 7000, end: DATE + 9000 })).toEqual({ sources: parts.slice(1), leftOut: [] });
	expect(await connectionFiles(dir, "lamo_b", window)).toEqual({ sources: [], leftOut: [] });
});

test("a player who reconnects in the window is cut from the first connection, and the later one's file is named as left out", async () => {
	const dir = await mkdtemp(join(tmpdir(), "again-"));
	const [first, later, after] = [join(dir, "lamo-1.mcpr"), join(dir, "lamo-2.mcpr"), join(dir, "lamo-3.mcpr")];

	await replay(first, CONNECTION_ROWS);
	await replay(later, CONNECTION_ROWS, DATE + 6500);
	await replay(after, CONNECTION_ROWS, DATE + 60_000);

	expect(await connectionFiles(dir, "lamo", { start: DATE + 1000, end: DATE + 9000 })).toEqual({ sources: [first], leftOut: [later] });
});

test("the spool's use is logged as a line per call: the day, the bytes and the count of replay files", async () => {
	const dir = await mkdtemp(join(tmpdir(), "usage-"));

	await writeFile(join(dir, "lamo-1.mcpr"), Buffer.alloc(100));
	await writeFile(join(dir, "lamo-2.mcpr.part"), Buffer.alloc(50));
	await logUsage(dir, new Date(2026, 10, 22, 9));
	await writeFile(join(dir, "lamo-3.mcpr"), Buffer.alloc(10));
	await logUsage(dir, new Date(2026, 10, 23, 0, 5));

	const lines = (await readFile(join(dir, "usage.jsonl"), "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

	expect(lines.map(({ date, bytes, files }) => ({ date, bytes, files }))).toEqual([
		{ date: "2026-11-22", bytes: 150, files: 2 },
		{ date: "2026-11-23", bytes: 160, files: 3 },
	]);
});
