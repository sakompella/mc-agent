import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Result, TaggedError } from "better-result";
import { Type } from "typebox";
import { Value } from "typebox/value";

export class BadSetting extends TaggedError("BadSetting")<{ message: string }> {}

/** Where the mod's viewer feed listens, from the same file the mod reads (docs/VIEWER_FEED.md). */
export interface FeedConfig {
	port: number;
	tokenFile: string;
}

const FeedConfigSchema = Type.Object({
	port: Type.Integer({ minimum: 1, maximum: 65535 }),
	token_file: Type.Optional(Type.String()),
});

export const defaultTokenFile = (home: string): string => join(home, ".local/state/lamo/viewer-feed-token");

export function parseFeedConfig(text: string, home = homedir()): Result<FeedConfig, BadSetting> {
	const raw = Result.try(() => JSON.parse(text));

	if (raw.isErr() || !Value.Check(FeedConfigSchema, raw.value)) return Result.err(new BadSetting({ message: "the viewer feed config needs an integer port and an optional token_file" }));

	const tokenFile = raw.value.token_file ?? defaultTokenFile(home);

	if (!isAbsolute(tokenFile)) return Result.err(new BadSetting({ message: "token_file must be an absolute path" }));

	return Result.ok({ port: raw.value.port, tokenFile });
}

function ipv4(text: string): number[] | null {
	const parts = text.split(".");

	if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return null;

	return parts.map(Number);
}

/** The eight 16-bit groups of an IPv6 address, or null. Embedded IPv4 and zone ids are not accepted. */
function ipv6(text: string): number[] | null {
	const halves = text.split("::");

	if (halves.length > 2) return null;

	const groups = halves.map((h) => (h === "" ? [] : h.split(":")));

	if (!groups.flat().every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;

	const [head = [], tail = []] = groups;
	const missing = 8 - head.length - tail.length;

	if (halves.length === 1 ? missing !== 0 : missing < 1) return null;

	return [...head, ...Array.from({ length: halves.length === 1 ? 0 : missing }, () => "0"), ...tail].map((g) => parseInt(g, 16));
}

/**
 * The address the viewer server may bind: loopback (127.0.0.0/8, ::1) or the tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48).
 * Mojang's textures and the feed must not be served anywhere else.
 */
export function bindHost(text: string): Result<string, BadSetting> {
	const v4 = ipv4(text);
	const v6 = ipv6(text);
	const loopback = (v4 !== null && v4[0] === 127) || (v6 !== null && v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1);
	const tailnet = (v4 !== null && v4[0] === 100 && ((v4[1] ?? 0) & 0xc0) === 64) || (v6 !== null && v6[0] === 0xfd7a && v6[1] === 0x115c && v6[2] === 0xa1e0);

	return loopback || tailnet ? Result.ok(text) : Result.err(new BadSetting({ message: `${text} is not a loopback or tailnet address` }));
}

/** A TCP port: an integer from 1 to 65535. */
export function parsePort(text: string): Result<number, BadSetting> {
	const port = /^\d{1,5}$/.test(text) ? Number(text) : 0;

	return port >= 1 && port <= 65535 ? Result.ok(port) : Result.err(new BadSetting({ message: `${text} is not a port from 1 to 65535` }));
}

/** The `Host` header values of this server's own pages. A request for any other host is refused, so a DNS-rebinding page cannot read the textures. */
export function ownHosts(host: string, port: number): Set<string> {
	const hostInUrl = host.includes(":") ? `[${host}]` : host;

	return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `${hostInUrl}:${port}`]);
}

/** The origins a page of this server has. A WebSocket upgrade from any other origin is refused, so another site cannot read the feed through the browser. */
export function ownOrigins(host: string, port: number): Set<string> {
	return new Set([...ownHosts(host, port)].map((h) => `http://${h}`));
}
