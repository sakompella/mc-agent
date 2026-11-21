#!/usr/bin/env bun
/**
 * Writes the director's OpenClaw config to the path given: `tools/director/openclaw.json`, with the Discord channel of `tools/director/discord.json` when DISCORD_GUILD_ID and
 * DISCORD_CHANNEL_ID are set (`openclaw.sh` reads them from the director's `discord.env`). The bot token stays an environment reference.
 */
import { join } from "node:path";

const [out] = process.argv.slice(2);

if (out === undefined) throw new Error("usage: bun tools/src/director-config.ts OUT");

const config = await Bun.file(join(import.meta.dir, "..", "director", "openclaw.json")).json();

const { DISCORD_GUILD_ID: guild, DISCORD_CHANNEL_ID: channel } = process.env;

if (guild !== undefined && guild !== "" && channel !== undefined && channel !== "") {
	const discord = (await Bun.file(join(import.meta.dir, "..", "director", "discord.json")).text()).replaceAll("${DISCORD_GUILD_ID}", guild).replaceAll("${DISCORD_CHANNEL_ID}", channel);

	Object.assign(config, JSON.parse(discord));
}

await Bun.write(out, `${JSON.stringify(config, null, 2)}\n`);
