import { createHash } from "node:crypto";
import { Effect, Option, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { type Difference, diff, type Json } from "./diff.ts";
import { conclude, type Findings, knownFile, roots } from "./report.ts";
import { rootsOf, type Roots, type Server, start } from "./server.ts";

const REPO = new URL("../../../", import.meta.url).pathname;

const FLAGS = "--host 127.0.0.1 --port {port} --runs-root {runs} --evals-root {evals} --decisions {decisions} --summaries-root {summaries} --no-summaries";

const PYTHON = `python3 {repo}run-viewer/server.py ${FLAGS}`;

const EFFECT = `bun {repo}run-viewer/src/server/main.ts ${FLAGS}`;

type Sender = "none" | "own" | "foreign";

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
});

const post = (sender: Sender, contentType: string, body: string): Request => ({
	...get("/api/papercuts/decisions", "/api/papercuts/decisions"),
	template: `POST /api/papercuts/decisions (${sender} origin, ${contentType})`,
	method: "POST",
	headers: [["content-type", contentType]],
	body: Option.some(body),
	sender,
	maskTimes: true,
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
	const headers = Object.fromEntries(RECORDED.flatMap((name) => response.headers.has(name) ? [[name, response.headers.get(name) ?? ""]] : []));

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

const ask = (old: Server, now: Server) => (request: Request): Effect.Effect<Asked> =>
	Effect.all([attempt(old, request), attempt(now, request)], { concurrency: 2 }).pipe(Effect.map(([was, is]) => ({ request, old: was, new: is })));

const differences = (asked: ReadonlyArray<Asked>): ReadonlyArray<Difference> =>
	asked.flatMap(({ request, old, new: now }) => diff(old, now, `${request.template}#`, request.maskTimes).map((delta) => ({ run: request.run, ...delta })));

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

	return [...facets, ...days].map((search) => get(`/api/heatmap${search}`, "/api/heatmap?filter"));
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

const decisionRequests = (reports: ReadonlyArray<string>): ReadonlyArray<Request> => {
	const decision = (report: string) => JSON.stringify({ report, decision: "waiting", reason: "the comparison harness", evidence: "the comparison harness" });

	return [
		post("none", "application/json", decision("x")),
		post("foreign", "application/json", decision("x")),
		post("own", "text/plain", decision("x")),
		post("own", "application/json", decision("no-such-report")),
		...reports.slice(0, 1).map((report) => post("own", "application/json", decision(report))),
	];
};

const Status = Schema.Struct({ status: Schema.Int });

/** How the old server answered, e.g. `200×5600 404×190`: a comparison of two servers that both fail proves nothing. */
const tally = (asked: ReadonlyArray<Asked>): string => {
	const counts = Map.groupBy(asked.flatMap((one) => Option.toArray(Schema.decodeUnknownOption(Status)(one.old))), (answer) => answer.status);

	return [...counts].toSorted(([left], [right]) => left - right).map(([status, answers]) => `${status}×${answers.length}`).join(" ");
};

const compareRoot = (logs: string, oldCommand: string, newCommand: string) =>
	Effect.scoped(
		Effect.gen(function* () {
			const roots: Roots = rootsOf(logs);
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

			const unknown = yield* batch([get("/api/nothing"), get("/api/runs/no-such-run", "/api/runs/:run", "no-such-run"), get("/api/runs/no-such-run/summaries", "/api/runs/:run/summaries", "no-such-run")]);
			const ids = unique(both(Ids, overview.runs).flatMap((seen) => seen.body.map((run) => run.id)));
			const sets = unique(both(Names, overview.sets).flatMap((seen) => seen.body));

			const filters = yield* batch(heatmapRequests(overview.heatmap));
			const maps = yield* batch(sets.map((name) => get(`/api/sets/${name}/map/settings.json`, "/api/sets/:set/map/settings.json")));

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
				[get("/api/papercuts", "/api/papercuts (after decisions)"), ...ids.slice(0, 1).map((id) => get(`/api/papercuts?run=${id}`, "/api/papercuts?run=:run (after decisions)", id))].map((request) => ({ ...request, maskTimes: true })),
			);

			const asked = [...Object.values(overview), ...unknown, ...filters, ...maps, ...perRun.flat(), ...decisions, ...decided];

			return { root: logs, requests: asked.length, statuses: tally(asked), differences: differences(asked) } satisfies Findings;
		}),
	);

export const viewer = Command.make(
	"viewer",
	{
		roots,
		known: knownFile,
		old: Flag.String("old").pipe(Flag.withDefault(PYTHON), Flag.withDescription("the command that starts the old server")),
		new: Flag.String("new").pipe(Flag.withDefault(EFFECT), Flag.withDescription("the command that starts the new server; {port}, {runs}, {evals}, {decisions}, {summaries} and {repo} are filled in")),
	},
	(flags) => Effect.forEach(flags.roots, (logs) => compareRoot(logs, flags.old, flags.new)).pipe(Effect.flatMap((all) => conclude(flags.known, all))),
);
