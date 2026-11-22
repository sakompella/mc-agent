#!/usr/bin/env bun
/**
 * Writes the director's OpenClaw config to the path given: `tools/director/openclaw.json`, with the chat channels of `channels.json` in the director's home
 * (`DIRECTOR_HOME`) when there is one, an OpenClaw `channels` block such as Telegram's. Its secrets stay environment references (`openclaw.sh` reads `channels.env`).
 */
import { join } from "node:path";

const [out] = process.argv.slice(2);

if (out === undefined) throw new Error("usage: bun tools/src/director-config.ts OUT");

const config = await Bun.file(join(import.meta.dir, "..", "director", "openclaw.json")).json();

const channels = Bun.file(join(process.env["DIRECTOR_HOME"] ?? ".", "channels.json"));

if (await channels.exists()) config.channels = await channels.json();

await Bun.write(out, `${JSON.stringify(config, null, 2)}\n`);
