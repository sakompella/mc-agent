import { Result, TaggedError } from "better-result";
import type { Server } from "./test-bot.ts";

export class BadServerConfig extends TaggedError("BadServerConfig")<{ message: string }> {}

const ASSIGNMENT = /^([A-Z][A-Z0-9_]*)=(.*)$/;

/** The value of a `KEY=value` line: a quoted string, or the text up to a trailing ` # comment`. Same lines as bench/site_env.py reads. */
function lineValue(raw: string): string {
	const quoted = /^(["'])(.*?)\1/.exec(raw);

	return quoted !== null ? (quoted[2] ?? "") : (raw.split(/\s+#/)[0] ?? "").trim();
}

/** Plain `KEY=value` lines only. Shell functions and anything else in run/site.env are ignored. */
export function parseSiteEnv(text: string): Map<string, string> {
	const values = new Map<string, string>();

	for (const line of text.split("\n")) {
		const match = ASSIGNMENT.exec(line);

		if (match?.[1] !== undefined) values.set(match[1], lineValue(match[2] ?? ""));
	}

	return values;
}

/**
 * The game server from MC_SERVER_HOST and MC_SERVER_PORT. The environment overrides the file, and with neither set
 * the server is a local one on 127.0.0.1:25565. Reads only these two keys, so nothing secret in the file is carried on.
 */
export function serverFrom(file: ReadonlyMap<string, string>, environment: Readonly<Record<string, string | undefined>>): Result<Server, BadServerConfig> {
	const setting = (key: string) => environment[key] ?? file.get(key);
	const host = setting("MC_SERVER_HOST") ?? "127.0.0.1";
	const rawPort = setting("MC_SERVER_PORT") ?? "25565";
	const port = Number(rawPort);

	if (!Number.isInteger(port) || port < 1 || port > 65_535) {
		return Result.err(new BadServerConfig({ message: `MC_SERVER_PORT is not a port number: "${rawPort}"` }));
	}

	return Result.ok({ host, port });
}

/** `serverFrom` with the file read from `path`. A missing file is the same as an empty one. */
export async function serverFromSiteEnvFile(path: string, environment: Readonly<Record<string, string | undefined>>): Promise<Result<Server, BadServerConfig>> {
	const text = await Bun.file(path).text().catch(() => "");

	return serverFrom(parseSiteEnv(text), environment);
}
