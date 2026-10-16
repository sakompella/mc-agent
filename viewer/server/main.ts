/**
 * The viewer server. It serves the built page and the block assets made from the client jar, and relays the mod's viewer feed to the
 * page over a WebSocket. Each page connection opens its own `GET /observe` on 127.0.0.1; the mod replays a snapshot on connect, so
 * this server keeps no world state. The browser never sees the feed token. It binds loopback or the tailnet only.
 */
import { readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { parseArgs } from "node:util";
import type { ServerWebSocket } from "bun";
import { Result } from "better-result";
import { type BadSetting, bindHost, type FeedConfig, ownHosts, ownOrigins, parseFeedConfig, parsePort } from "./config.ts";

const VIEWER = join(import.meta.dir, "..");

const PAGE = join(VIEWER, "dist");

const BLOCK_ASSETS = join(VIEWER, "generated", "mc");

const DEFAULT_CONFIG = join(VIEWER, "..", "client", "sodium-min", "config", "lamo-viewer-feed.json");

/** Past this much unsent data the socket closes rather than drop bytes mid-stream; the page reconnects and gets a fresh snapshot. */
const BACKPRESSURE_LIMIT = 64 * 1024 * 1024;

interface Relay {
	abort: AbortController;
}

const { values } = parseArgs({
	options: {
		config: { type: "string", default: DEFAULT_CONFIG },
		host: { type: "string", default: "127.0.0.1" },
		port: { type: "string", default: "8768" },
	},
});

/** The setting, or a one-line message and exit: these are mistakes in how the server was started. */
function setting<T>(result: Result<T, BadSetting>): T {
	if (result.isOk()) return result.value;

	console.error(`viewer server: ${result.error.message}`);
	process.exit(2);
}

const host = setting(bindHost(values.host));

const port = setting(parsePort(values.port));

const feed: FeedConfig = setting(parseFeedConfig(readFileSync(values.config, "utf8")));

const hosts = ownHosts(host, port);

const origins = ownOrigins(host, port);

const gzipped = new Map<string, Uint8Array<ArrayBuffer>>();

/** A file under `root`, or null for paths that leave it or are not valid percent-encoding. */
function fileUnder(root: string, path: string): string | null {
	const decoded = Result.try(() => decodeURIComponent(path));

	if (decoded.isErr()) return null;

	const full = normalize(join(root, decoded.value));

	return full.startsWith(root + "/") ? full : null;
}

async function staticFile(root: string, path: string, request: Request): Promise<Response> {
	const full = fileUnder(root, path);
	const file = full === null ? null : Bun.file(full);

	if (full === null || file === null || !(await file.exists())) return new Response("Not found", { status: 404 });

	const headers = { "Content-Type": file.type, "Cache-Control": "no-cache" };

	if (full.endsWith(".json") && (request.headers.get("Accept-Encoding") ?? "").includes("gzip")) {
		const body = gzipped.get(full) ?? Bun.gzipSync(await file.bytes());
		gzipped.set(full, body);

		return new Response(body, { headers: { ...headers, "Content-Encoding": "gzip" } });
	}

	return new Response(file, { headers });
}

async function relay(ws: ServerWebSocket<Relay>): Promise<void> {
	const token = (await Bun.file(feed.tokenFile).text()).trim();
	const response = await fetch(`http://127.0.0.1:${feed.port}/observe`, { headers: { Authorization: `Bearer ${token}` }, signal: ws.data.abort.signal });

	if (!response.ok || response.body === null) {
		ws.close(1011, `feed answered ${response.status}`);

		return;
	}

	for await (const chunk of response.body) {
		if (ws.readyState !== WebSocket.OPEN) break;
		ws.send(chunk);
	}

	ws.close(1000, "feed ended");
}

Bun.serve<Relay>({
	hostname: host,
	port,
	async fetch(request, server) {
		const url = new URL(request.url);

		if (!hosts.has(request.headers.get("Host") ?? "")) return new Response("Forbidden host", { status: 403 });

		if (url.pathname === "/feed") {
			if (!origins.has(request.headers.get("Origin") ?? "")) return new Response("Forbidden origin", { status: 403 });

			return server.upgrade(request, { data: { abort: new AbortController() } }) ? undefined : new Response("Expected a WebSocket", { status: 400 });
		}

		if (url.pathname.startsWith("/mc/")) return staticFile(BLOCK_ASSETS, url.pathname.slice("/mc/".length), request);

		return staticFile(PAGE, url.pathname === "/" ? "index.html" : url.pathname.slice(1), request);
	},
	websocket: {
		backpressureLimit: BACKPRESSURE_LIMIT,
		closeOnBackpressureLimit: true,
		open(ws) {
			console.log("viewer connected; opening the feed");
			relay(ws).catch((error: Error) => {
				if (ws.data.abort.signal.aborted) return;
				console.log(`feed relay failed: ${error.message}`);
				ws.close(1011, "feed unreachable");
			});
		},
		message() {},
		close(ws) {
			ws.data.abort.abort();
			console.log("viewer disconnected");
		},
	},
});

console.log(`viewer on http://${host.includes(":") ? `[${host}]` : host}:${port}/, feed on 127.0.0.1:${feed.port}`);
