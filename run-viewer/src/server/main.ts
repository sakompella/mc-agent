import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BunHttpServer, BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Layer, Option, Redacted, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpServer } from "effect/http";
import { serverDir, templatesDir } from "@lamo/liveeval/worlds";
import { parseSettings, Sets, withEnvironment } from "@lamo/tools/site";
import { app, mapsOf } from "./app.ts";
import { mapDirOf } from "./bluemap.ts";
import { LiveFeed } from "./live.ts";
import { decisionLog } from "./papercuts.ts";
import { RunRecords } from "./run-records.ts";
import { Summarizer, SummaryModel } from "./summaries.ts";

const HERE = new URL("..", import.meta.url).pathname;

const VIEWER = join(HERE, "..");

const REPO = join(VIEWER, "..");

const SCRIPT_ENTRIES = ["app/entry.ts"];

class BundleFailed extends Schema.TaggedError<BundleFailed>()("BundleFailed", { logs: Schema.String }) {
	override get message(): string {
		return `bun build failed:\n${this.logs}`;
	}
}

/** The pages' scripts by URL path, bundled from src/ once per process. Nothing built is written to the repo. */
const bundle = Effect.tryPromise({
	try: () => Bun.build({ entrypoints: SCRIPT_ENTRIES.map((entry) => join(HERE, entry)), target: "browser", splitting: true }),
	catch: (error) => new BundleFailed({ logs: String(error) }),
}).pipe(
	Effect.filterOrFail(
		(built) => built.success,
		(built) => new BundleFailed({ logs: built.logs.map(String).join("\n") }),
	),
	Effect.flatMap((built) => Effect.promise(() => Promise.all(built.outputs.map(async (output) => [`/${output.path.split("/").at(-1) ?? ""}`, new Uint8Array(await output.arrayBuffer())] as const)))),
	Effect.map((scripts) => new Map(scripts)),
);

/** The `openai` endpoint summaries ask, from the env file as `site_env.load` reads it: the environment wins for the keys the file has. */
const endpoint = (file: string) =>
	Effect.gen(function* () {
		const text = yield* Effect.sync(() => {
			try {
				return readFileSync(file, "utf8");
			} catch {
				return "";
			}
		});

		const settings = withEnvironment(yield* parseSettings("env", file, text), process.env);
		const base = settings.get("OPENAI_BASE_URL");

		return base === undefined || base === "" ? Option.none() : Option.some({ base, key: Redacted.make(settings.get("OPENAI_API_KEY") ?? "") });
	});

const viewer = Command.make(
	"run-viewer",
	{
		host: Flag.String("host").pipe(Flag.atLeast(1), Flag.withDescription("an address to listen on; repeat for more")),
		port: Flag.Int("port").pipe(Flag.withDefault(8771)),
		runsRoot: Flag.String("runs-root").pipe(Flag.withDefault(join(REPO, "logs", "programming-runs"))),
		evalsRoot: Flag.String("evals-root").pipe(Flag.withDefault(join(REPO, "logs", "runs"))),
		decisions: Flag.String("decisions").pipe(Flag.withDefault(join(REPO, "logs", "papercuts", "decisions.jsonl")), Flag.withDescription("the papercut decision log; the viewer appends to it")),
		summariesRoot: Flag.String("summaries-root").pipe(Flag.withDefault(join(REPO, "logs", "run-summaries")), Flag.withDescription("where each run's summaries are cached")),
		summaryTokens: Flag.Int("summary-tokens").pipe(Flag.withDefault(400_000), Flag.withDescription("the most tokens a run's summaries may take")),
		envFile: Flag.String("env-file").pipe(Flag.withDefault(join(REPO, ".env")), Flag.withDescription("the file with OPENAI_BASE_URL and OPENAI_API_KEY, the endpoint summaries ask")),
		noSummaries: Flag.Boolean("no-summaries").pipe(Flag.withDefault(false)),
	},
	(flags) =>
		Effect.gen(function* () {
			const scripts = yield* bundle;
			const sets = yield* Sets;
			const named = yield* Effect.forEach(yield* sets.names, (name) => sets.named(name).pipe(Effect.option));
			const local = named.flatMap(Option.toArray);
			const maps = mapsOf(local, (set) => mapDirOf(set, REPO));

			const worlds = mapsOf(local, (set) => {
				const server = serverDir(REPO, set.serverDir);

				return set.serverSsh === undefined ? { server, templates: templatesDir(server, process.env["MC_BENCH_TEMPLATES"]) } : undefined;
			});

			const site = { evalsRoot: flags.evalsRoot, runsRoot: flags.runsRoot, pages: VIEWER, scripts, decisions: decisionLog(flags.decisions), maps, worlds };
			const asked = flags.noSummaries ? Option.none() : yield* endpoint(flags.envFile);

			const summaries = Option.match(asked, {
				onNone: () => Summarizer.layer(flags.summariesRoot, flags.summaryTokens),
				onSome: ({ base, key }) => Summarizer.layerWithModel(flags.summariesRoot, flags.summaryTokens).pipe(Layer.provide(SummaryModel.layer(base, key)), Layer.provide(FetchHttpClient.layer)),
			});

			const listen = (hostname: string) =>
				Layer.mergeAll(HttpServer.serve(app(site)), Layer.effectDiscard(HttpServer.HttpServer.use(() => Console.log(`run viewer on http://${hostname}:${flags.port}/`)))).pipe(
					Layer.provide(BunHttpServer.layerServer({ hostname, port: flags.port })),
				);

			const [first = "127.0.0.1", ...more] = flags.host;

			return yield* Layer.launch(
				Layer.mergeAll(listen(first), ...more.map(listen)).pipe(
					Layer.provide(Layer.mergeAll(RunRecords.layer({ runs: flags.runsRoot, evals: flags.evalsRoot }), summaries, LiveFeed.layer.pipe(Layer.provide(FetchHttpClient.layer)))),
				),
			);
		}),
);

Command.run(viewer, { version: "0.0.0" }).pipe(Effect.provide(Sets.layer(REPO, process.env)), Effect.provide(BunServices.layer), BunRuntime.runMain);
