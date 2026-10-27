import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { Data, Effect, Option, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { type Difference, diff, isFields, type Json } from "./diff.ts";
import { wholeRuns } from "./known.ts";
import { frozenRoots } from "./frozen.ts";
import { conclude, type Findings, knownFile, readKnown, roots } from "./report.ts";
import { type Server, start } from "./server.ts";
import { Sets } from "../site.ts";

const REPO = new URL("../../../", import.meta.url).pathname;

const FLAGS = "--host 127.0.0.1 --port {port} --runs-root {runs} --evals-root {evals} --decisions {decisions} --summaries-root {summaries} --no-summaries";

const PYTHON = `python3 {repo}run-viewer/server.py ${FLAGS}`;

const EFFECT = `bun {repo}run-viewer/src/server/main.ts ${FLAGS}`;

type Sender = "none" | "own" | "foreign";

/** What stands for the new server's answer on the old side: the old server asked the same, the old server asked where a route moved from, or, for a route the old server never had, the file the new one should send (`undefined`: there is none). */
type OldSide = Data.TaggedEnum<{ Same: {}; Moved: { readonly url: string }; File: { readonly path: string | undefined } }>;

const OldSide = Data.taggedEnum<OldSide>();

/** One question asked of both servers. `template` names it for `known.json`: `:run` stands for `run`, and `:image` for a frame's name. */
interface Request {
	readonly run: string;
	readonly template: string;
	readonly method: "GET" | "POST";
	readonly url: string;
	readonly headers: ReadonlyArray<readonly [string, string]>;
	readonly body: Option.Option<string>;
	readonly sender: Sender;
	readonly maskTimes: boolean;
	/** The answer may be a refusal or a miss; a server error is never right. */
	readonly optional: boolean;
	readonly old: OldSide;
}

const NO_RUN = "-";

const get = (url: string, template: string = url, run: string = NO_RUN, headers: Request["headers"] = []): Request => ({
	run,
	template: `GET ${template}`,
	method: "GET",
	url,
	headers,
	body: Option.none(),
	sender: "none",
	maskTimes: false,
	optional: false,
	old: OldSide.Same(),
});

const optionally = (request: Request): Request => ({ ...request, optional: true });

const post = (sender: Sender, contentType: string, body: string, accepted = false): Request => ({
	...get("/api/papercuts/decisions", "/api/papercuts/decisions"),
	template: `POST /api/papercuts/decisions (${sender} origin, ${contentType})`,
	method: "POST",
	headers: [["content-type", contentType]],
	body: Option.some(body),
	sender,
	maskTimes: true,
	optional: !accepted,
});

const RECORDED = ["content-type", "etag", "cache-control"];

const readBody = (type: string, text: string, bytes: Uint8Array): Json => {
	if (type.startsWith("application/json")) return JSON.parse(text);

	if (type.startsWith("text/")) return text;

	return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
};

const answer = async (server: Server, request: Request): Promise<Json> => {
	const origin = { none: [], own: [["origin", server.origin]], foreign: [["origin", "http://elsewhere.example"]] }[request.sender];

	const response = await fetch(server.origin + request.url, {
		method: request.method,
		headers: [...request.headers, ...origin].map(([name, value]) => [name, value]),
		body: Option.getOrUndefined(request.body),
		redirect: "manual",
	});

	const bytes = new Uint8Array(await response.arrayBuffer());
	const type = response.headers.get("content-type") ?? "";
	const text = new TextDecoder().decode(bytes).replaceAll(server.directory, "<server>");
	const body: Json = bytes.length === 0 ? "" : readBody(type, text, bytes);
	const headers = Object.fromEntries(RECORDED.flatMap((name) => (response.headers.has(name) ? [[name, response.headers.get(name) ?? ""]] : [])));

	return { status: response.status, headers, body };
};

const attempt = (server: Server, request: Request) =>
	Effect.tryPromise(() => answer(server, request)).pipe(
		Effect.retry({ times: 3 }),
		Effect.catch((failure) => Effect.succeed<Json>({ status: 0, failure: String(failure.cause) })),
	);

interface Asked {
	readonly request: Request;
	readonly old: Json;
	readonly new: Json;
}

const typeOf = (path: string): string => (path.endsWith(".json") ? "application/json" : "application/octet-stream");

/** A file as a server would send it: its status and body. */
const fileAnswer = async (path: string | undefined): Promise<Json> => {
	const file = path === undefined ? undefined : Bun.file(path);

	if (file === undefined || path === undefined || !(await file.exists())) return { status: 404 };

	const bytes = await file.bytes();

	return { status: 200, body: readBody(typeOf(path), new TextDecoder().decode(bytes), bytes) };
};

/** An answer's status, and its body when it found something: what a file on disk can be compared with. */
const content = (answer: Json): Json => {
	const status = statusOf(answer);

	return status === 200 && isFields(answer) && answer["body"] !== undefined ? { status, body: answer["body"] } : { status };
};

const ask =
	(old: Server, now: Server) =>
	(request: Request): Effect.Effect<Asked> =>
		OldSide.$match(request.old, {
			Same: () => Effect.all([attempt(old, request), attempt(now, request)], { concurrency: 2 }),
			Moved: ({ url }) => Effect.all([attempt(old, { ...request, url }), attempt(now, request)], { concurrency: 2 }),
			File: ({ path }) => Effect.all([Effect.promise(() => fileAnswer(path)), Effect.map(attempt(now, request), content)], { concurrency: 2 }),
		}).pipe(Effect.map(([was, is]) => ({ request, old: was, new: is })));

const Status = Schema.Struct({ status: Schema.Int });

const statusOf = (answer: Json): number => Option.match(Schema.decodeUnknownOption(Status)(answer), { onNone: () => 0, onSome: (seen) => seen.status });

const failed = (request: Request, answer: Json): boolean => {
	const status = statusOf(answer);

	return status === 0 || status >= 500 || (!request.optional && status >= 400);
};

/** Two servers that fail the same way agree, so a failure on either side is a difference of its own. */
const failures = (asked: ReadonlyArray<Asked>): ReadonlyArray<Difference> =>
	asked.flatMap(({ request, old, new: now }) =>
		failed(request, old) || failed(request, now) ? [{ run: request.run, path: `${request.template}#/unexpected-status`, old: Option.some(statusOf(old)), new: Option.some(statusOf(now)) }] : [],
	);

const Listed = Schema.Struct({ id: Schema.optionalKey(Schema.String), run: Schema.optionalKey(Schema.String) });

/** The run a listing's item belongs to: a run's summary or heatmap row names it by `id`, a papercut by `run`. */
const runOf = (item: Json, dropped: ReadonlySet<string>): Option.Option<string> =>
	Option.flatMap(Schema.decodeUnknownOption(Listed)(item), (seen) => Option.fromUndefinedOr([seen.id, seen.run].find((name) => name !== undefined && dropped.has(name))));

const listingOf = (answer: Json): Option.Option<ReadonlyArray<Json>> => {
	if (!isFields(answer) || answer["body"] === undefined) return Option.none();
	const body = answer["body"];
	const items = isFields(body) && body["runs"] !== undefined ? body["runs"] : body;

	return Array.isArray(items) ? Option.some(items) : Option.none();
};

/** A listing without the items of `dropped` runs. */
const withoutRuns = (answer: Json, dropped: ReadonlySet<string>): Json => {
	const keep = (item: Json): boolean => Option.isNone(runOf(item, dropped));

	if (!isFields(answer) || Option.isNone(listingOf(answer))) return answer;
	const body = answer["body"] ?? null;

	return { ...answer, body: isFields(body) ? { ...body, runs: Option.getOrElse(listingOf(answer), () => []).filter(keep) } : Option.getOrElse(listingOf(answer), () => []).filter(keep) };
};

/** Each dropped run's items in a listing, old against new, so a whole-run entry is seen to match. */
const droppedItems = (request: Request, old: Json, now: Json, dropped: ReadonlySet<string>): ReadonlyArray<Difference> => {
	const of = (answer: Json) =>
		Map.groupBy(
			Option.getOrElse(listingOf(answer), () => []).flatMap((item) => Option.toArray(runOf(item, dropped)).map((run) => [run, item] as const)),
			([run]) => run,
		);

	const [was, is] = [of(old), of(now)];

	const items = (found: ReadonlyMap<string, ReadonlyArray<readonly [string, Json]>>, run: string): Option.Option<Json> =>
		Option.fromUndefinedOr(found.get(run)).pipe(Option.map((pairs) => pairs.map(([, item]) => item)));

	return [...new Set([...was.keys(), ...is.keys()])].flatMap((run) => {
		const [before, after] = [items(was, run), items(is, run)];

		return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ run, path: `${request.template}#/listing`, old: before, new: after }];
	});
};

const differences = (asked: ReadonlyArray<Asked>, dropped: ReadonlySet<string>): ReadonlyArray<Difference> => [
	...asked.flatMap(({ request, old, new: now }) =>
		diff(withoutRuns(old, dropped), withoutRuns(now, dropped), `${request.template}#`, request.maskTimes).map((delta) => ({ run: request.run, ...delta })),
	),
	...asked.flatMap(({ request, old, new: now }) => droppedItems(request, old, now, dropped)),
	...failures(asked),
];

const runsIn = async (runs: string, dropped: ReadonlySet<string>): Promise<number> => {
	const names = (await readdir(runs).catch(() => [])).filter((name) => !dropped.has(name));
	const found = await Promise.all(names.map((name) => Bun.file(join(runs, name, "records", "manifest.json")).exists()));

	return found.filter(Boolean).length;
};

/** The runs a root holds, against the runs each server lists: an empty or short listing would leave nothing to compare. */
const discovery = (held: number, runs: Asked, dropped: ReadonlySet<string>): ReadonlyArray<Difference> => {
	const listed = (answer: Json): number => Option.match(Schema.decodeUnknownOption(Ids)(withoutRuns(answer, dropped)), { onNone: () => 0, onSome: (seen) => seen.body.length });
	const [old, now] = [listed(runs.old), listed(runs.new)];
	const short = held === 0 || old !== held || now !== held;

	return short ? [{ run: NO_RUN, path: `discovery#/runs (the root holds ${held})`, old: Option.some(old), new: Option.some(now) }] : [];
};

const Ids = Schema.Struct({ body: Schema.Array(Schema.Struct({ id: Schema.String })) });

const Names = Schema.Struct({ body: Schema.Array(Schema.String) });

const Papercuts = Schema.Struct({ body: Schema.Array(Schema.Struct({ id: Schema.String })) });

const Etag = Schema.Struct({ headers: Schema.Struct({ etag: Schema.String }) });

const Options = Schema.Struct({
	body: Schema.Struct({
		runs: Schema.Array(Schema.Struct({ date: Schema.String })),
		options: Schema.Struct({ task: Schema.Array(Schema.String), scene: Schema.Array(Schema.String), agent: Schema.Array(Schema.String), frame: Schema.Array(Schema.String) }),
	}),
});

const Moments = Schema.Struct({
	body: Schema.Struct({
		moments: Schema.Array(Schema.Struct({ kind: Schema.String, image: Schema.optionalKey(Schema.String), images: Schema.optionalKey(Schema.Array(Schema.String)) })),
	}),
});

/** What both answers say, put together; an answer that does not have the shape adds nothing. */
const both = <S extends Schema.Decoder<unknown>>(schema: S, asked: Asked): ReadonlyArray<S["Type"]> =>
	[asked.old, asked.new].flatMap((json) => Option.toArray(Schema.decodeUnknownOption(schema)(json)));

const unique = (values: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(values)].toSorted();

const query = (name: string, value: string): string => `?${new URLSearchParams({ [name]: value })}`;

const heatmapRequests = (asked: Asked): ReadonlyArray<Request> => {
	const seen = both(Options, asked);
	const dates = unique(seen.flatMap((one) => one.body.runs.map((run) => run.date)));
	const facets = (["task", "scene", "agent", "frame"] as const).flatMap((name) => unique(seen.flatMap((one) => one.body.options[name])).map((value) => query(name, value)));
	const days = [...dates.slice(0, 1).map((day) => query("since", day)), ...dates.slice(-1).map((day) => query("until", day)), "?since=not-a-date"];

	return [...facets, ...days].map((search) => optionally(get(`/api/heatmap${search}`, "/api/heatmap?filter")));
};

const imageRequests = (id: string, asked: Asked): ReadonlyArray<Request> => {
	const moments = both(Moments, asked).flatMap((one) => one.body.moments);
	const frames = unique(moments.filter((moment) => moment.kind !== "client").flatMap((moment) => [...Option.toArray(Option.fromUndefinedOr(moment.image)), ...(moment.images ?? [])]));
	const client = unique(moments.filter((moment) => moment.kind === "client").flatMap((moment) => Option.toArray(Option.fromUndefinedOr(moment.image))));

	return [
		...frames.map((image) => get(`/api/runs/${id}/frames/${image}`, "/api/runs/:run/frames/:image", id)),
		...client.map((image) => get(`/api/runs/${id}/client-frames/${image}`, "/api/runs/:run/client-frames/:image", id)),
	];
};

const MapSettings = Schema.Struct({ body: Schema.Struct({ lowres: Schema.Struct({ tileSize: Schema.Tuple([Schema.Int, Schema.Int]) }), startPos: Schema.Tuple([Schema.Number, Schema.Number]) }) });

type MapName = "arena" | "task";

/** Where a set's BlueMap maps are on this host, as the viewer finds them; none for a set whose server runs elsewhere or whose settings are refused. */
const mapsDirOf = (name: string) =>
	Effect.gen(function* () {
		const set = yield* (yield* Sets).named(name);

		return set.serverSsh === undefined ? Option.some(join(set.serverDir || REPO, "server", "bluemap", "web", "maps")) : Option.none();
	}).pipe(Effect.catchTag("ConfigInvalid", () => Effect.succeed(Option.none<string>())));

/** A file of a set's map. The arena map was served at `/map/`, so the old server is asked there; the old server has no task map, so the file in the set's BlueMap directory stands for it. */
const mapRequest = (set: string, maps: Option.Option<string>, map: MapName, file: string, template: string): Request => ({
	...optionally(get(`/api/sets/${set}/maps/${map}/${file}`, `/api/sets/:set/maps/${map}/${template}`)),
	old: map === "arena" ? OldSide.Moved({ url: `/api/sets/${set}/map/${file}` }) : OldSide.File({ path: Option.getOrUndefined(Option.map(maps, (dir) => join(dir, map, file))) }),
});

/** The low-res tiles (LOD 1) around the map's start position; some are missing, and both sides must say so alike. */
const tileRequests = (set: string, maps: Option.Option<string>, map: MapName, settings: Asked): ReadonlyArray<Request> => {
	const found = both(MapSettings, settings)[0];
	const centre = found === undefined ? [] : [[Math.floor(found.body.startPos[0] / found.body.lowres.tileSize[0]), Math.floor(found.body.startPos[1] / found.body.lowres.tileSize[1])] as const];

	return centre.flatMap(([x, z]) => [-1, 0, 1].flatMap((dx) => [-1, 0, 1].map((dz) => mapRequest(set, maps, map, `tiles/1/x${x + dx}/z${z + dz}.png`, "tiles/1/x:x/z:z.png"))));
};

const decisionRequests = (reports: ReadonlyArray<string>): ReadonlyArray<Request> => {
	const decision = (report: string) => JSON.stringify({ report, decision: "waiting", reason: "the comparison harness", evidence: "the comparison harness" });

	return [
		post("none", "application/json", decision("x")),
		post("foreign", "application/json", decision("x")),
		post("own", "text/plain", decision("x")),
		post("own", "application/json", decision("no-such-report")),
		...reports.slice(0, 1).map((report) => post("own", "application/json", decision(report), true)),
	];
};

/** How the old server answered, e.g. `200×5600 404×190`: a comparison of two servers that both fail proves nothing. */
const tally = (asked: ReadonlyArray<Asked>): string => {
	const counts = Map.groupBy(
		asked.flatMap((one) => Option.toArray(Schema.decodeUnknownOption(Status)(one.old))),
		(answer) => answer.status,
	);

	return [...counts]
		.toSorted(([left], [right]) => left - right)
		.map(([status, answers]) => `${status}×${answers.length}`)
		.join(" ");
};

const compareRoot = (logs: string, oldCommand: string, newCommand: string, dropped: ReadonlySet<string>) =>
	Effect.scoped(
		Effect.gen(function* () {
			const { roots } = yield* frozenRoots(logs);
			const old = yield* start("old", oldCommand, roots, REPO);
			const now = yield* start("new", newCommand, roots, REPO);
			const one = ask(old, now);
			const batch = (requests: ReadonlyArray<Request>) => Effect.forEach(requests, one, { concurrency: 8 });

			const overview = yield* Effect.all({
				runs: one(get("/api/runs")),
				sets: one(get("/api/sets")),
				papercuts: one(get("/api/papercuts")),
				heatmap: one(get("/api/heatmap")),
			});

			const unknown = yield* batch(
				[get("/api/nothing"), get("/api/runs/no-such-run", "/api/runs/:run", "no-such-run"), get("/api/runs/no-such-run/summaries", "/api/runs/:run/summaries", "no-such-run")].map(optionally),
			);

			const ids = unique(both(Ids, overview.runs).flatMap((seen) => seen.body.map((run) => run.id)));
			const held = yield* Effect.promise(() => runsIn(roots.runs, dropped));
			const sets = unique(both(Names, overview.sets).flatMap((seen) => seen.body));

			const filters = yield* batch(heatmapRequests(overview.heatmap));
			const mapsDirs = yield* Effect.forEach(sets, mapsDirOf);
			const mapsOf = sets.flatMap((set, index) => (["arena", "task"] as const).map((map) => ({ set, map, dir: mapsDirs[index] ?? Option.none<string>() })));
			const maps = yield* batch(mapsOf.map(({ set, map, dir }) => mapRequest(set, dir, map, "settings.json", "settings.json")));
			const tiles = yield* batch(maps.flatMap((settings, index) => Option.toArray(Option.fromUndefinedOr(mapsOf[index])).flatMap(({ set, map, dir }) => tileRequests(set, dir, map, settings))));

			const perRun = yield* Effect.forEach(ids, (id) =>
				Effect.gen(function* () {
					const full = yield* one(get(`/api/runs/${id}`, "/api/runs/:run", id));
					const etags = Option.toArray(Schema.decodeUnknownOption(Etag)(full.old)).map((seen) => seen.headers.etag);
					const revalidations = etags.map((etag) => get(`/api/runs/${id}`, "/api/runs/:run (If-None-Match)", id, [["if-none-match", etag]]));

					const rest = yield* batch([
						get(`/api/runs/${id}/summaries`, "/api/runs/:run/summaries", id),
						get(`/api/papercuts?run=${id}`, "/api/papercuts?run=:run", id),
						...revalidations,
						...imageRequests(id, full),
					]);

					return [full, ...rest];
				}),
			);

			const reports = both(Papercuts, overview.papercuts).flatMap((seen) => seen.body.map((report) => report.id));
			const decisions = yield* batch(decisionRequests(reports));

			const decided = yield* batch(
				[get("/api/papercuts", "/api/papercuts (after decisions)"), ...ids.slice(0, 1).map((id) => get(`/api/papercuts?run=${id}`, "/api/papercuts?run=:run (after decisions)", id))].map(
					(request) => ({ ...request, maskTimes: true }),
				),
			);

			const asked = [...Object.values(overview), ...unknown, ...filters, ...maps, ...tiles, ...perRun.flat(), ...decisions, ...decided];

			return { root: logs, requests: asked.length, statuses: tally(asked), differences: [...discovery(held, overview.runs, dropped), ...differences(asked, dropped)] } satisfies Findings;
		}),
	).pipe(Effect.provide(Sets.layer(REPO, process.env)));

export const viewer = Command.make(
	"viewer",
	{
		roots,
		known: knownFile,
		old: Flag.String("old").pipe(Flag.withDefault(PYTHON), Flag.withDescription("the command that starts the old server")),
		new: Flag.String("new").pipe(Flag.withDefault(EFFECT), Flag.withDescription("the command that starts the new server; {port}, {runs}, {evals}, {decisions}, {summaries} and {repo} are filled in")),
	},
	(flags) =>
		readKnown(flags.known).pipe(
			Effect.flatMap((known) => Effect.forEach(flags.roots, (logs) => compareRoot(logs, flags.old, flags.new, wholeRuns(known)))),
			Effect.flatMap((all) => conclude(flags.known, all)),
		),
);
