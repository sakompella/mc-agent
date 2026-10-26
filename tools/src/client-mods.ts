import { createHash } from "node:crypto";
import { join } from "node:path";
import { Duration, Effect, FileSystem, Schema } from "effect";
import { HttpClient } from "effect/http";
import { fail, type ToolFailed } from "./tool.ts";

/** A mod jar the client instances are built from: its file name, where it comes from and the SHA-512 it must have. */
export const Mod = Schema.Struct({ file: Schema.String, url: Schema.String, sha512: Schema.String });

export type Mod = Schema.Schema.Type<typeof Mod>;

export const ModTable = Schema.Record(Schema.String, Mod);

export const sha512 = (data: Uint8Array): string => createHash("sha512").update(data).digest("hex");

/** client/mods.json: the mods by key. */
export const readMods = (client: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		return yield* fs.readFileString(join(client, "mods.json")).pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(ModTable))), Effect.orDie);
	});

/** The mod's bytes from `url`, which must have the SHA-512 the table gives. */
export const download = (mod: Mod, timeout: Duration.Input = Duration.seconds(60)): Effect.Effect<Uint8Array, ToolFailed, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient;
		const response = yield* client.get(mod.url, { headers: { "User-Agent": "clef-minecraft/0.1" } }).pipe(Effect.flatMap((answer) => answer.arrayBuffer));
		const data = new Uint8Array(response);

		if (sha512(data) !== mod.sha512) return yield* fail("client", `sha512 mismatch for ${mod.file}`);

		return data;
	}).pipe(
		Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(fail("client", `${mod.file}: download timed out`)) }),
		Effect.catchTag("HttpClientError", (error) => Effect.fail(fail("client", `${mod.file}: ${error.message}`))),
	);
