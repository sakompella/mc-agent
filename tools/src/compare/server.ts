import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schedule, Schema } from "effect";

export class StartFailed extends Schema.TaggedError<StartFailed>()("StartFailed", { server: Schema.String, command: Schema.String }) {
	override get message(): string {
		return `the ${this.server} server did not start: ${this.command}`;
	}
}

/** One logs directory as the viewer reads it. */
export interface Roots {
	readonly runs: string;
	readonly evals: string;
	readonly decisions: string;
	readonly summaries: string;
}

export const rootsOf = (logs: string): Roots => ({
	runs: join(logs, "programming-runs"),
	evals: join(logs, "runs"),
	decisions: join(logs, "papercuts", "decisions.jsonl"),
	summaries: join(logs, "run-summaries"),
});

export interface Server {
	readonly name: string;
	readonly origin: string;
	readonly directory: string;
}

const freePort = (): number => {
	const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const { port } = probe;
	probe.stop(true);

	return port;
};

/** A private copy of what a viewer writes to (the decision log and the summaries' cache), so no server touches the real ones. */
const copyWritable = async (name: string, roots: Roots): Promise<Roots> => {
	const directory = await mkdtemp(join(tmpdir(), `compare-${name}-`));
	const copy: Roots = { ...roots, decisions: join(directory, "decisions.jsonl"), summaries: join(directory, "summaries") };
	await mkdir(copy.summaries);
	await cp(roots.decisions, copy.decisions).catch(() => undefined);
	await cp(roots.summaries, copy.summaries, { recursive: true }).catch(() => undefined);

	return copy;
};

const fill = (word: string, values: Readonly<Record<string, string>>): string => word.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole);

/** Starts `template` (words split on spaces; `{port}`, `{runs}`, `{evals}`, `{decisions}`, `{summaries}` and `{repo}` filled in) and waits until it answers. It stops with the scope. */
export const start = (name: string, template: string, roots: Roots, repo: string) =>
	Effect.acquireRelease(
		Effect.gen(function* () {
			const port = freePort();
			const copy = yield* Effect.promise(() => copyWritable(name, roots));
			const argv = template.split(/\s+/).map((word) => fill(word, { ...copy, repo, port: String(port) }));
			const child = Bun.spawn(argv, { stdout: "ignore", stderr: "inherit" });
			const server: Server = { name, origin: `http://127.0.0.1:${port}`, directory: join(copy.decisions, "..") };
			const answers = Effect.tryPromise(() => fetch(`${server.origin}/api/sets`)).pipe(Effect.filterOrFail(() => child.exitCode === null));
			yield* answers.pipe(Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 240 }), Effect.mapError(() => new StartFailed({ server: name, command: argv.join(" ") })));

			return { server, child };
		}),
		({ server, child }) => Effect.promise(async () => {
			child.kill();
			await child.exited;
			await rm(server.directory, { recursive: true, force: true });
		}),
	).pipe(Effect.map(({ server }) => server));
