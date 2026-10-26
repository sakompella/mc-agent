import { Context, Duration, Effect, Layer, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { GameSet } from "./site.ts";

const DEFAULT_TIMEOUT = Duration.seconds(60);

export type RemoteHost = "server" | "client";

export class RemoteFailed extends Schema.TaggedError<RemoteFailed>()("RemoteFailed", {
	host: Schema.Literals(["server", "client"]),
	command: Schema.String,
	exitCode: Schema.optional(Schema.Int),
	stderr: Schema.String,
}) {
	override get message(): string {
		return `${this.host}: ${this.command}: ${this.exitCode === undefined ? "" : `exit ${this.exitCode}: `}${this.stderr}`;
	}
}

export interface RemoteResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export const shellQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

export class Remote extends Context.Service<
	Remote,
	{
		/** A nonzero exit is a result; `RemoteFailed` is a command that did not run or did not finish. */
		run(host: RemoteHost, command: string): Effect.Effect<RemoteResult, RemoteFailed>;
		/** The text of the file at `path` on the host, which must exist. */
		read(host: RemoteHost, path: string): Effect.Effect<string, RemoteFailed>;
	}
>()("lamo/tools/Remote") {
	/** Runs commands through the set's MC_SERVER_SSH or MC_CLIENT_SSH, or in a local shell for a host the set does not name an ssh command for. */
	static readonly layer = (set: GameSet, timeout: Duration.Input = DEFAULT_TIMEOUT): Layer.Layer<Remote, never, ChildProcessSpawner.ChildProcessSpawner> =>
		Layer.effect(
			Remote,
			Effect.gen(function* () {
				const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

				const run = (host: RemoteHost, command: string): Effect.Effect<RemoteResult, RemoteFailed> => {
					const ssh = host === "server" ? set.serverSsh : set.clientSsh;
					const [program, ...args] = ssh === undefined ? ["sh", "-c", command] : [...ssh, command];
					const failed = (stderr: string): RemoteFailed => new RemoteFailed({ host, command, stderr });

					return Effect.scoped(
						Effect.gen(function* () {
							const handle = yield* spawner.spawn(ChildProcess.make(program ?? "sh", args, { stdin: "ignore" }));

							const [stdout, stderr, exitCode] = yield* Effect.all(
								[Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
								{ concurrency: "unbounded" },
							);

							return { stdout, stderr, exitCode };
						}),
					).pipe(
						Effect.mapError((error) => failed(error.message)),
						Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(failed("timed out")) }),
					);
				};

				const read = (host: RemoteHost, path: string): Effect.Effect<string, RemoteFailed> => {
					const command = `cat ${shellQuote(path)}`;

					return run(host, command).pipe(
						Effect.flatMap((result) =>
							result.exitCode === 0 ? Effect.succeed(result.stdout) : Effect.fail(new RemoteFailed({ host, command, exitCode: result.exitCode, stderr: result.stderr.trim() })),
						),
					);
				};

				return Remote.of({ run, read });
			}),
		);
}
