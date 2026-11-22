import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { McprWriter, readMcpr, type ReplayMetaData } from "../src/mcpr.ts";
import { f32, f64, Frames, framePacket, packet, readVarInt, varInt } from "../src/mc-wire.ts";
import { phases, PROTOCOL, Recorder } from "../src/replay-proxy.ts";

const string = (text: string): Buffer => Buffer.concat([varInt(Buffer.byteLength(text)), Buffer.from(text)]);

/** `body` on the wire: its length first, and with compression (`threshold` 0 or more) a data length of 0 or the deflated packet. */
const wire = (body: Buffer, threshold: number): Buffer => {
	if (threshold < 0) return Buffer.concat([varInt(body.length), body]);

	const inner = body.length >= threshold ? Buffer.concat([varInt(body.length), deflateSync(body)]) : Buffer.concat([varInt(0), body]);

	return Buffer.concat([varInt(inner.length), inner]);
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

test("a .mcpr holds the records, metadata.json and the recording's CRC, and reads back", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mcpr-"));
	const path = join(dir, "lamo-test.mcpr");
	const writer = new McprWriter(path, new Date(2026, 10, 22, 3, 4, 5));
	const first = packet(0x02, Buffer.alloc(20, 1));
	const second = packet(0x2c, Buffer.alloc(100_000, 2));

	const metadata: ReplayMetaData = {
		singleplayer: false,
		serverName: "127.0.0.1:25565",
		duration: 250,
		date: 1,
		mcversion: "1.21.11",
		fileFormat: "MCPR",
		fileFormatVersion: 14,
		protocol: PROTOCOL,
		generator: "test",
		selfId: 7,
		players: [],
	};

	writer.record(0, first);
	writer.record(250, second);
	await writer.finish(metadata);

	expect(await readdir(dir)).toEqual(["lamo-test.mcpr"]);

	const read = readMcpr(await readFile(path));

	expect(read.metadata).toEqual(metadata);
	expect(read.records).toEqual([
		{ time: 0, packet: first },
		{ time: 250, packet: second },
	]);
});

test("a session is recorded from Login Success, without Set Compression, and the player is added where it says it moved", () => {
	const records: Array<Buffer> = [];
	const begun: Array<string> = [];

	const recorder = new Recorder(1000, (player) => {
		begun.push(player);

		return { record: (_time, bytes) => records.push(Buffer.from(bytes)) };
	});

	const uuid = Buffer.alloc(16, 0xab);
	let now = 1000;
	const toServer = (body: Buffer, threshold = 256) => recorder.serverbound(wire(body, threshold), (now += 10));
	const toClient = (body: Buffer, threshold = 256) => recorder.clientbound(wire(body, threshold), (now += 10));

	toServer(packet(0x00, varInt(PROTOCOL), string("127.0.0.1"), Buffer.from([0x63, 0xdd]), varInt(2)), -1);
	toServer(packet(0x00, string("lamo"), uuid), -1);
	toClient(packet(0x03, varInt(256)), -1);
	toClient(packet(0x02, uuid, string("lamo"), varInt(0)));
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

	const ids = records.map((each) => readVarInt(each, 0)?.[0]);

	expect(ids).toEqual([0x02, 0x07, 0x03, 0x30, 0x61, 0x01, 0x61, 0x51, 0x23, 0x51]);
	expect(records[5]).toEqual(packet(0x01, varInt(42), uuid, varInt(155), f64(1.5), f64(64), f64(-2.5), Buffer.from([0, 7, 64, 64]), varInt(0)));
	expect(phases(records.map((each) => ({ time: 0, packet: each }))).map((each) => each.phase)).toEqual([
		"login",
		"configuration",
		"configuration",
		"play",
		"play",
		"play",
		"play",
		"play",
		"play",
		"play",
	]);
	expect(recorder.metadata(5, "test")).toMatchObject({ selfId: 42, players: ["abababab-abab-abab-abab-abababababab"], duration: 130 });
});

test("a status ping is forwarded and not recorded", () => {
	const recorder = new Recorder(0, () => ({ record: () => expect.unreachable() }));

	recorder.serverbound(wire(packet(0x00, varInt(PROTOCOL), string("localhost"), Buffer.from([0x63, 0xdd]), varInt(1)), -1), 0);
	recorder.clientbound(wire(packet(0x00, string("{}")), -1), 0);

	expect(recorder.stopped).toBe("not a login");
});
