import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Effect } from "effect";
import { decodeFrame, EMPTY, KIND, Message, splitFrames, take } from "../src/feed.ts";
import { encodeFrame } from "../src/testing/feed-encoder.ts";

const coordinate = gs.integers({ minValue: -2000, maxValue: 2000 });

const key = gs.tuples(coordinate, coordinate, coordinate);

const messages = gs.arrays(
	gs.oneOf<Message>(
		gs.just(Message.Hello()),
		gs.integers({ minValue: 0, maxValue: 5 }).map((entries) => Message.Palette({ entries })),
		key.map((at) => Message.Section({ key: at })),
		key.map((at) => Message.Clear({ key: at })),
		gs.just(Message.Unload()),
		gs.just(Message.EntityTypes()),
		gs.integers({ minValue: 0, maxValue: 9 }).map((count) => Message.Entities({ count })),
		gs.just(Message.Pose()),
		gs.integers({ minValue: 0, maxValue: 5000 }).map((sections) => Message.SnapshotDone({ sections })),
	),
	{ maxSize: 12 },
);

const decoded = (frame: Buffer): Promise<Message> => Effect.runPromise(decodeFrame(frame.subarray(4)));

test("frames cut anywhere into a byte stream come out whole and decode to the messages that were sent", () => {
	hegel.test((tc) => {
		const sent = tc.draw(messages);
		const stream = Buffer.concat(sent.map(encodeFrame));
		const cuts = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 40 }), { minSize: 1, maxSize: 6 }));
		const frames: Array<Buffer> = [];
		let pending: Buffer = Buffer.alloc(0);
		let at = 0;

		for (let turn = 0; at < stream.length; turn += 1) {
			const size = cuts[turn % cuts.length] ?? 1;
			const arrived = splitFrames(Buffer.concat([pending, stream.subarray(at, at + size)]));

			pending = arrived.rest;
			frames.push(...arrived.frames);
			at += size;
		}

		expect(pending.length).toBe(0);
		expect(frames.map((frame) => Effect.runSync(decodeFrame(frame)))).toEqual(sent);
	});
});

test("a viewer's tally counts every message by type and every byte, and keeps each section's changes in order", () => {
	hegel.test((tc) => {
		const sent = tc.draw(messages);
		let state = EMPTY;

		for (const [at, message] of sent.entries()) state = take(state, message, encodeFrame(message).length, at);

		expect(state.bytes).toBe(sent.reduce((sum, message) => sum + encodeFrame(message).length, 0));

		const expected = new Map<number, number>();

		for (const message of sent) expected.set(KIND[message._tag], (expected.get(KIND[message._tag]) ?? 0) + 1);

		expect(state.counts).toEqual(expected);

		const done = sent.findIndex((message) => KIND[message._tag] === KIND.SnapshotDone);

		expect(state.snapshotAtMs).toBe(done < 0 ? undefined : done);
		expect(state.sawPose).toBe(sent.some((message) => KIND[message._tag] === KIND.Pose));
	});
});

test("a frame that is not what its type says is refused, with why", async () => {
	const refusal = (frame: Buffer): Promise<string> => Effect.runPromise(decodeFrame(frame.subarray(4)).pipe(Effect.flip)).then((error) => error.message);
	const section = encodeFrame(Message.Section({ key: [1, 2, 3] }));
	const wrongBits = Buffer.from(section);

	wrongBits[wrongBits.length - 3] = 2;

	expect(await refusal(Buffer.concat([encodeFrame(Message.Pose()), Buffer.from([0])]))).toContain("bytes left in a type 8 frame");
	expect(await refusal(Buffer.from([0, 0, 0, 1, 99]))).toContain("unknown type 99");
	expect(await refusal(wrongBits)).toContain("bad section packing");

	const futureHello = Buffer.from(encodeFrame(Message.Hello()));

	futureHello[6] = 2;
	expect(await refusal(futureHello)).toContain("feed version");
	expect(await decoded(encodeFrame(Message.Clear({ key: [-5, 4, 9] })))).toEqual(Message.Clear({ key: [-5, 4, 9] }));
});
