import { Clock, Effect, FileSystem, Schema } from "effect";
import { writeAtomic } from "@lamo/liveeval/world-backup";
import { Bridge, type Json } from "./bridge.ts";
import type { ControlSession } from "./bridge-control.ts";

export const WAIT_MS = 5000;

export class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

export const failed = (reason: string) => new CheckFailed({ reason });

const Slot = Schema.StructWithRest(Schema.Struct({ index: Schema.Int, count: Schema.optionalKey(Schema.Number), name: Schema.optionalKey(Schema.String) }), [
	Schema.Record(Schema.String, Schema.Unknown),
]);

/** What `GET /screen` says: the open screen and, on a menu, every slot, the empty ones too. */
export const Screen = Schema.StructWithRest(Schema.Struct({ screen: Schema.optionalKey(Schema.String), slots: Schema.optionalKey(Schema.Array(Slot)) }), [
	Schema.Record(Schema.String, Schema.Unknown),
]);

export type Screen = typeof Screen.Type;

/** The item name and count a slot must show; an empty slot is `[null, 0]` and must name nothing. */
export type Expected = Readonly<Record<number, readonly [name: string | null, count: number]>>;

/** The screen's slots by index. Empty slots are explicit, so an absent slot cannot pass as empty. */
export const slotItems = (screen: Screen): Effect.Effect<ReadonlyMap<number, typeof Slot.Type>, CheckFailed> =>
	Effect.gen(function* () {
		const slots = screen.slots ?? [];
		const indexed = new Map(slots.map((slot) => [slot.index, slot]));

		if (indexed.size !== slots.length) return yield* failed("duplicate menu slot index");

		return indexed;
	});

export const matches = (screen: Screen, expected: Expected): Effect.Effect<boolean, CheckFailed> =>
	Effect.map(slotItems(screen), (slots) =>
		Object.entries(expected).every(([index, [name, count]]) => {
			const slot = slots.get(Number(index));

			return slot !== undefined && slot.count === count && (count > 0 ? slot.name === name : !("name" in slot));
		}),
	);

const jsonText = <A>(value: A): string => `${JSON.stringify(value, null, 2)}\n`;

export const writeJson = <A>(path: string, value: A) => writeAtomic(path, jsonText(value));

export const appendJson = <A>(path: string, value: A) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		yield* fs.writeFileString(path, `${JSON.stringify(value)}\n`, { flag: "a" });
	});

export const seconds = Effect.map(Clock.currentTimeMillis, (ms) => ms / 1000);

/** The client as the check drives it: the screen it reads, the frames it keeps, and the inputs it sends, each logged under `out`. */
export type Driver = Effect.Success<ReturnType<typeof driver>>;

export const driver = (out: string, control: ControlSession) =>
	Effect.gen(function* () {
		const bridge = yield* Bridge;
		const fs = yield* FileSystem.FileSystem;
		let frameNumber = 0;

		const frame = (label: string) =>
			Effect.gen(function* () {
				const requested = yield* Clock.currentTimeMillis;

				while (true) {
					const got = yield* bridge.frame({ format: "png", size: { width: 640, height: 360 }, level: 1 });

					if (got.capturedAtMs >= requested) {
						frameNumber += 1;
						const name = `${String(frameNumber).padStart(3, "0")}-${label}`;

						yield* fs.writeFile(`${out}/frames/${name}.png`, got.bytes);
						yield* writeJson(`${out}/frames/${name}.json`, {
							"X-Frame-Id": String(got.frameId),
							"X-Screen-Id": String(got.screenId),
							"X-Captured-At-Ms": String(got.capturedAtMs),
							"X-Encode-Ms": String(got.encodeMs),
							"X-Source-Width": got.source === undefined ? null : String(got.source.width),
							"X-Source-Height": got.source === undefined ? null : String(got.source.height),
						});

						return got.screenId;
					}

					if ((yield* Clock.currentTimeMillis) >= requested + WAIT_MS) return yield* failed("fresh frame timed out");
					yield* Effect.sleep("50 millis");
				}
			});

		/** Sends one input, once: the tick's outcome must be the expected one, and a lost answer is not retried. */
		const input = (body: Json, refused = false) =>
			Effect.gen(function* () {
				yield* Effect.flatMap(seconds, (at) => appendJson(`${out}/actions.jsonl`, { at, input: body, expect_refused: refused }));
				const record = yield* control.apply(body);

				yield* appendJson(`${out}/actions.jsonl`, { record });
				const expected = refused ? "rejected" : "applied";

				if (record.state !== expected) return yield* failed(`input ${record.receipt.commandId}: ${record.state}, expected ${expected}`);
			});

		/** A click on a menu slot, for the screen of a fresh frame unless `screen` names the one it was meant for. */
		const click = (slot: number, label: string, options: { readonly button?: "left" | "right"; readonly shift?: boolean; readonly screen?: number; readonly refused?: boolean } = {}) =>
			Effect.gen(function* () {
				const identity = options.screen ?? (yield* frame(label));

				yield* input({ click: { slot, button: options.button ?? "left", shift: options.shift ?? false, screen: identity } }, options.refused ?? false);
			});

		const waitScreen = (kind: string, label: string, expected?: Expected) =>
			Effect.gen(function* () {
				const deadline = (yield* Clock.currentTimeMillis) + WAIT_MS;
				let last: Screen = {};

				while ((yield* Clock.currentTimeMillis) < deadline) {
					last = yield* bridge.call("/screen", Screen);

					if (last.screen === kind && (expected === undefined || (yield* matches(last, expected)))) {
						yield* writeJson(`${out}/${label}.screen.json`, last);
						yield* frame(label);
						yield* appendJson(`${out}/checks.jsonl`, { check: label, passed: true, screen: last });

						return last;
					}

					yield* Effect.sleep("100 millis");
				}

				yield* appendJson(`${out}/checks.jsonl`, { check: label, passed: false, screen: last, expected });
				yield* frame(`${label}-failed`);

				return yield* failed(`${label}: expected ${kind} with ${JSON.stringify(expected)}, got ${JSON.stringify(last)}`);
			});

		return { frame, input, click, waitScreen };
	});
