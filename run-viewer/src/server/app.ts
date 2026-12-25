import { isIP } from "node:net";
import { join } from "node:path";
import { Effect, Option, Predicate, Result, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import type { RecordUnreadable } from "@lamo/liveeval/run-records";
import { type GameSet, Sets } from "@lamo/tools/site";
import type { Json } from "@lamo/core/json";
import { Decision, GuiTimeline, Heatmap, Papercuts, Run, RunSummaries, Scene, SetNames, Summaries } from "../wire.ts";
import { mapFile } from "./bluemap.ts";
import { guiOf, GuiUnavailable } from "./gui.ts";
import { BOUNDARY, LiveFeed } from "./live.ts";
import { type DecisionLog, DecisionInvalid, items, parseDecision, readReports } from "./papercuts.ts";
import { RunRecords, type RunNotFound } from "./run-records.ts";
import { sceneOf, SceneUnavailable, type WorldPlaces } from "./scene.ts";
import { Summarizer } from "./summaries.ts";
import { FilterInvalid, heatmap, parseFilters } from "./tracks.ts";

/** What the routes read from beyond the services: the evaluator's root, the pages, the bundled scripts, the decision log, each set's BlueMap maps and where its worlds are. */
export interface Site {
	readonly evalsRoot: string;
	readonly runsRoot: string;
	readonly pages: string;
	readonly scripts: ReadonlyMap<string, Uint8Array>;
	readonly decisions: DecisionLog;
	readonly maps: ReadonlyMap<string, string>;
	readonly worlds: ReadonlyMap<string, WorldPlaces>;
}

const PAGES: ReadonlyMap<string, string> = new Map([
	["/", "index.html"],
	["/heatmap", "index.html"],
	["/papercuts", "index.html"],
]);

const MAX_DECISION_BYTES = 16_000;

const IMMUTABLE = { "Cache-Control": "public, max-age=31536000, immutable" };

const NO_CACHE = { "Cache-Control": "no-cache" };

type Headers = Readonly<Record<string, string>>;

const send = (status: number, body: Uint8Array | string, contentType: string, headers: Headers = {}): HttpServerResponse.HttpServerResponse =>
	HttpServerResponse.uint8Array(Predicate.isString(body) ? new TextEncoder().encode(body) : body, {
		status,
		contentType,
		headers: { "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "frame-ancestors 'none'", ...headers },
	});

const text = (status: number, body: string): HttpServerResponse.HttpServerResponse => send(status, body, "text/plain");

const json = <S extends Schema.Top>(schema: S, value: S["Type"], headers: Headers = {}) =>
	Schema.encodeEffect(schema)(value).pipe(
		Effect.orDie,
		Effect.map((encoded) => send(200, JSON.stringify(encoded), "application/json", headers)),
	);

/** Python's `unquote`: a bad escape stays as it was. */
const unquote = (path: string): string => {
	try {
		return decodeURIComponent(path);
	} catch {
		return path;
	}
};

/** The `host[:port]` of a URL as Python's `urlsplit(url).netloc` reads it, unnormalized. */
const netloc = (url: string): string => /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(url)?.[1] ?? "";

/** Python's `Message.get_content_type()`: the lowercased type before any parameter, `text/plain` when there is none. */
const contentType = (header: string | undefined): string => {
	const type = (header ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

	return type.split("/").length === 2 ? type : "text/plain";
};

type Answer = Effect.Effect<Option.Option<HttpServerResponse.HttpServerResponse>, never, RunRecords | Summarizer | LiveFeed | Sets>;

type Route = readonly [pattern: RegExp, answer: (match: RegExpExecArray, query: URLSearchParams, site: Site) => Answer];

const some = Effect.map(Option.some<HttpServerResponse.HttpServerResponse>);

const failed = (error: { readonly _tag: string; readonly message: string }): HttpServerResponse.HttpServerResponse => text(500, `${error._tag}: ${error.message}`);

/** A run that is not one the viewer reads answers 404 with the reason, which for a REPL-era run names the tag that reads it. */
const forRun = <A, R>(effect: Effect.Effect<A, RunNotFound | RecordUnreadable, R>, answer: (value: A) => HttpServerResponse.HttpServerResponse) =>
	effect.pipe(
		Effect.map(answer),
		Effect.catchTag("RunNotFound", (missing) => Effect.succeed(text(404, missing.reason))),
		Effect.catchTag("RecordUnreadable", (error) => Effect.succeed(failed(error))),
		Effect.map(Option.some),
	);

const reportsOf = (site: Site, run: Option.Option<string>) =>
	Effect.gen(function* () {
		const runs = yield* (yield* RunRecords).runIds;

		return runs.filter(({ id }) => Option.isNone(run) || run.value === id).flatMap(({ id, startedAt }) => readReports(join(site.runsRoot, id), id, startedAt));
	});

const lastQuery = (query: URLSearchParams, name: string): Option.Option<string> =>
	Option.fromUndefinedOr(
		query
			.getAll(name)
			.filter((value) => value !== "")
			.at(-1),
	);

const GET: ReadonlyArray<Route> = [
	[
		/^\/api\/runs$/,
		() =>
			RunRecords.use((records) => records.list).pipe(
				Effect.flatMap((runs) => json(RunSummaries, runs)),
				Effect.catchTag("RecordUnreadable", (error) => Effect.succeed(failed(error))),
				some,
			),
	],
	[
		/^\/api\/papercuts$/,
		(_, query, site) =>
			reportsOf(site, lastQuery(query, "run")).pipe(
				Effect.flatMap((reports) => json(Papercuts, items(reports, site.decisions), NO_CACHE)),
				Effect.catchTag("RecordUnreadable", (error) => Effect.succeed(failed(error))),
				some,
			),
	],
	[
		/^\/api\/heatmap$/,
		(_, query, site) =>
			Effect.gen(function* () {
				const filters = Effect.try({ try: () => parseFilters(query), catch: (error) => (error instanceof FilterInvalid ? error : new FilterInvalid(String(error))) });
				const chosen = yield* Effect.result(filters);

				if (Result.isFailure(chosen)) return text(400, chosen.failure.message);
				const runs = new Set((yield* (yield* RunRecords).runIds).map(({ id }) => id));

				return yield* json(
					Heatmap,
					heatmap(site.evalsRoot, chosen.success, (id) => runs.has(id)),
				);
			}).pipe(
				Effect.catchTag("RecordUnreadable", (error) => Effect.succeed(failed(error))),
				some,
			),
	],
	[
		/^\/api\/sets$/,
		() =>
			Sets.use((sets) => sets.names).pipe(
				Effect.flatMap((names) => json(SetNames, names)),
				some,
			),
	],
	[
		/^\/api\/sets\/([^/]+)\/live$/,
		(match) =>
			LiveFeed.use((feeds) => feeds.watch(match[1] ?? "")).pipe(
				Effect.map(Option.map((frames) => HttpServerResponse.stream(frames, { contentType: `multipart/x-mixed-replace; boundary=${BOUNDARY}`, headers: { "Cache-Control": "no-store" } }))),
			),
	],
	[
		/^\/api\/sets\/([^/]+)\/maps\/((?:arena|task)\/(?:settings\.json|tiles\/1\/x-?[0-9]+\/z-?[0-9]+\.png))$/,
		(match, _, site) =>
			Effect.sync(() => {
				const [set = "", file = ""] = [match[1], match[2]];
				const root = site.maps.get(set);
				const body = root === undefined ? undefined : mapFile(root, file);

				return Option.fromUndefinedOr(body).pipe(Option.map((found) => send(200, found, file.endsWith(".json") ? "application/json" : "image/png", NO_CACHE)));
			}),
	],
	[
		/^\/api\/runs\/([^/]+)\/frames\/([0-9a-f]{64})$/,
		(match) =>
			forRun(
				RunRecords.use((records) => records.image(match[1] ?? "", match[2] ?? "")),
				(found) => Option.match(found, { onNone: () => text(404, "no such frame"), onSome: (image) => send(200, image.bytes, image.type, IMMUTABLE) }),
			),
	],
	[
		/^\/api\/runs\/([^/]+)\/client-frames\/([0-9]+\.jpg)$/,
		(match) =>
			forRun(
				RunRecords.use((records) => records.clientFrame(match[1] ?? "", match[2] ?? "")),
				(found) => Option.match(found, { onNone: () => text(404, "no such client frame"), onSome: (jpeg) => send(200, jpeg, "image/jpeg", IMMUTABLE) }),
			),
	],
	[
		/^\/api\/runs\/([^/]+)\/scene$/,
		(match, _, site) =>
			Effect.gen(function* () {
				const scene = sceneOf(site.evalsRoot, match[1] ?? "", (set) => site.worlds.get(set));

				if (scene instanceof SceneUnavailable) return text(404, scene.reason);
				const encoded = yield* Schema.encodeEffect(Scene)(scene).pipe(Effect.orDie);

				return send(200, Bun.gzipSync(JSON.stringify(encoded)), "application/json", { "Content-Encoding": "gzip", ...NO_CACHE });
			}).pipe(some),
	],
	[
		/^\/api\/runs\/([^/]+)\/gui$/,
		(match, _, site) =>
			Effect.gen(function* () {
				const gui = yield* Effect.tryPromise(() => guiOf(site.evalsRoot, match[1] ?? ""));

				if (gui instanceof GuiUnavailable) return text(404, gui.reason);
				const encoded = yield* Schema.encodeEffect(GuiTimeline)(gui).pipe(Effect.orDie);

				return send(200, Bun.gzipSync(JSON.stringify(encoded)), "application/json", { "Content-Encoding": "gzip", ...NO_CACHE });
			}).pipe(
				Effect.catchTag("UnknownError", (error) => Effect.succeed(text(500, `the replay did not read: ${String(error.cause)}`))),
				some,
			),
	],
	[
		/^\/api\/runs\/([^/]+)\/summaries$/,
		(match) =>
			RunRecords.use((records) => records.read(match[1] ?? "")).pipe(
				Effect.flatMap((run) => Summarizer.use((summaries) => summaries.view(run))),
				Effect.flatMap((view) => json(Summaries, view, NO_CACHE)),
				(answer) => forRun(answer, (response) => response),
			),
	],
];

const runPage = (run: string, ifNoneMatch: string | undefined) =>
	Effect.gen(function* () {
		const records = yield* RunRecords;
		const tag = `"${yield* records.version(run)}"`;

		if (ifNoneMatch === tag) return send(304, "", "application/json", { ETag: tag });

		return yield* json(Run, yield* records.read(run), { ETag: tag, ...NO_CACHE });
	});

const RUN = /^\/api\/runs\/([^/]+)$/;

const get = (path: string, query: URLSearchParams, site: Site, headers: Headers): Answer =>
	Effect.gen(function* () {
		const page = PAGES.get(path);

		if (page !== undefined) return Option.some(send(200, yield* Effect.promise(() => Bun.file(join(site.pages, page)).bytes()), "text/html; charset=utf-8", NO_CACHE));

		for (const [pattern, answer] of GET) {
			const match = pattern.exec(path);

			if (match === null) continue;
			const answered = yield* answer(match, query, site);

			if (Option.isSome(answered)) return answered;
		}

		const run = RUN.exec(path);

		if (run !== null) return yield* forRun(runPage(run[1] ?? "", headers["if-none-match"]), (response) => response);
		const script = site.scripts.get(path);

		return Option.fromUndefinedOr(script).pipe(Option.map((body) => send(200, body, "text/javascript; charset=utf-8", NO_CACHE)));
	});

const decide = (request: HttpServerRequest.HttpServerRequest, site: Site) =>
	Effect.gen(function* () {
		const { headers } = request;
		const sender = netloc(headers["origin"] || headers["referer"] || "");

		if (sender === "" || sender !== headers["host"]) return text(403, "decisions come from the viewer's own page");

		if (contentType(headers["content-type"]) !== "application/json") return text(415, "send application/json");
		const length = headers["content-length"] ?? "";

		if (!/^[0-9]+$/.test(length)) return text(400, "a decision has a Content-Length");

		if (Number(length) > MAX_DECISION_BYTES) return text(413, "decision too large");
		const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
		const entry = Effect.try({ try: (): Json => JSON.parse(body), catch: (error) => new DecisionInvalid({ reason: `not JSON: ${String(error)}` }) });
		const parsed = yield* Effect.result(entry);

		if (Result.isFailure(parsed)) return text(400, parsed.failure.reason);
		const reports = yield* reportsOf(site, Option.none());
		const decision = parseDecision(parsed.success, new Set(reports.map((report) => report.id)), new Date(yield* Effect.clockWith((clock) => clock.currentTimeMillis)));

		if (decision instanceof DecisionInvalid) return text(400, decision.reason);
		site.decisions.append(decision);

		return yield* json(Decision, decision);
	}).pipe(Effect.catchTag("RecordUnreadable", (error) => Effect.succeed(failed(error))));

/**
 * Whether `host`, a request's `Host`, is an address or a name only this network gives the viewer: an IP address, a name without a dot, or a tailnet name. Any other is a
 * public name, which its owner can point here to read the viewer from a page of theirs (DNS rebinding).
 */
const isOwnHost = (host: string | undefined): boolean => {
	const url = URL.parse(`http://${host ?? ""}`);

	return url !== null && (isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0 || !url.hostname.includes(".") || url.hostname.endsWith(".ts.net"));
};

/** The viewer's answer to one request. */
export const app = (site: Site) =>
	Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest;

		if (!isOwnHost(request.headers["host"])) return text(403, "the viewer is not served under that name");
		const url = new URL(request.url, "http://viewer");
		const path = unquote(url.pathname);

		if (request.method === "POST") return path === "/api/papercuts/decisions" ? yield* decide(request, site) : text(404, "not found");

		if (request.method !== "GET" && request.method !== "HEAD") return text(501, "Unsupported method");
		const answered = yield* get(path, url.searchParams, site, request.headers);

		return Option.getOrElse(answered, () => text(404, "not found"));
	});

export const mapsOf = <A>(sets: ReadonlyArray<GameSet>, dirOf: (set: GameSet) => A | undefined): ReadonlyMap<string, A> =>
	new Map(sets.flatMap((set) => Option.toArray(Option.fromUndefinedOr(dirOf(set))).map((dir) => [set.name, dir] as const)));
