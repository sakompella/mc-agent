import { Bridge } from "@lamo/tools/bridge";
import { Effect, Fiber, FileSystem, Ref, Schedule, type Scope } from "effect";
import { CLIENT_FRAMES_DIR } from "./run-files.ts";

const QUALITY = 70;

export interface FramesSummary {
	readonly frames: number;
	readonly bytes: number;
	readonly busy: number;
	readonly failed: number;
}

export interface Recording {
	/** Stops the poller and answers what it kept. */
	readonly stop: Effect.Effect<FramesSummary>;
}

/**
 * The client's own screen during an agent run, for the user and never for the agent: the newest frame about once a second, at the source size,
 * kept in `client-frames/<captured-at ms>.jpg` with one line per frame in `client-frames/index.jsonl`. A frame the bridge gave already is not
 * kept twice; a 429 (both encoder slots busy) counts as `busy`.
 */
export const recordClientFrames = (runDir: string): Effect.Effect<Recording, never, Bridge | FileSystem.FileSystem | Scope.Scope> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const bridge = yield* Bridge;
		const dir = `${runDir}/${CLIENT_FRAMES_DIR}`;
		const counts = yield* Ref.make<FramesSummary>({ frames: 0, bytes: 0, busy: 0, failed: 0 });
		const last = yield* Ref.make<number | undefined>(undefined);
		const count = (key: keyof FramesSummary, by = 1) => Ref.update(counts, (sofar) => ({ ...sofar, [key]: sofar[key] + by }));

		yield* fs.makeDirectory(dir).pipe(Effect.orDie);

		const poll = bridge.frame({ format: "jpeg", size: "source", quality: QUALITY }).pipe(
			Effect.flatMap((frame) =>
				Effect.gen(function* () {
					if ((yield* Ref.get(last)) === frame.frameId) return;
					yield* Ref.set(last, frame.frameId);
					const file = `${frame.capturedAtMs}.jpg`;
					const line = { at: frame.capturedAtMs, file, frame: frame.frameId, screen: frame.screenId, bytes: frame.bytes.length, encode_ms: frame.encodeMs };

					yield* fs.writeFile(`${dir}/${file}`, frame.bytes);
					yield* fs.writeFileString(`${dir}/index.jsonl`, `${JSON.stringify(line)}\n`, { flag: "a" });
					yield* count("frames");
					yield* count("bytes", frame.bytes.length);
				}),
			),
			Effect.catchTag("BridgeBusy", () => count("busy")),
			Effect.catch(() => count("failed")),
		);

		const fiber = yield* Effect.forkScoped(Effect.repeat(poll, Schedule.fixed("1 second")));

		return { stop: Effect.andThen(Fiber.interrupt(fiber), Ref.get(counts)) };
	});
