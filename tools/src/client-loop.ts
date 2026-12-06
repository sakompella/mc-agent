import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import net from "node:net";
import { join } from "node:path";
import { Clock, Data, Duration, Effect, FileSystem, Schedule } from "effect";
import { Command } from "effect/cli";
import { guardPlan } from "./hidden-client.ts";
import { isoLocalOffset } from "./local-time.ts";
import { Sets } from "./site.ts";
import { CHECKOUT, runTool } from "./tool.ts";

const MAX_RESTARTS = 3;

/** A client that ran this long before it exited was up, so the restarts before it no longer count against MAX_RESTARTS: a client the mod's tick watchdog halts now and then is brought back each time. */
const STEADY_RUN = Duration.minutes(5);

const BREACH_CODES: ReadonlyArray<number> = [30, 31, 32, 33, 34];

const LOG_LIMIT = 10_000_000;

const LOG_KEEP = 3;

const RSS_EVERY = Duration.minutes(5);

const RSS_LOG_LIMIT = 1_000_000;

const GUARD_TICK_MS = 20;

const RESTART_PAUSE = Duration.seconds(10);

const SERVER_POLL = Duration.seconds(5);

/** How the hidden client ended: it exited with a code, or a signal killed it. */
export type Exit = Data.TaggedEnum<{ Exited: { readonly code: number }; Signalled: { readonly signal: number } }>;

export const Exit = Data.taggedEnum<Exit>();

/** What the loop does after an exit: stop with the loop's own exit code (a guard breach is recorded first), or start the client again. */
export type Verdict = Data.TaggedEnum<{ Stop: { readonly code: number; readonly breach: boolean }; Restart: {}; GiveUp: {} }>;

export const Verdict = Data.taggedEnum<Verdict>();

/**
 * Guard breach (30 to 34): stop, never relaunch. Clean exit: stop. Killed by a signal: stop, the game may be orphaned.
 * Any other code: relaunch, at most MAX_RESTARTS times in a row.
 */
export const verdictOn = (exit: Exit, restarts: number): Verdict =>
	Exit.$match(exit, {
		Signalled: ({ signal }) => Verdict.Stop({ code: 128 + signal, breach: false }),
		Exited: ({ code }) => {
			if (code === 0) return Verdict.Stop({ code: 0, breach: false });

			if (BREACH_CODES.includes(code)) return Verdict.Stop({ code, breach: true });

			return restarts >= MAX_RESTARTS ? Verdict.GiveUp() : Verdict.Restart();
		},
	});

/** What the loop touches, so a test can stand in for the game. */
export interface Client {
	readonly serverUp: Effect.Effect<boolean>;
	/** Runs the client once; interrupting it stops the client. */
	readonly run: Effect.Effect<Exit>;
	readonly log: (line: string) => Effect.Effect<void>;
	readonly recordBreach: (code: number) => Effect.Effect<void>;
	readonly pause: (duration: Duration.Duration) => Effect.Effect<void>;
}

/** Runs the client until a verdict says stop. Its value is the exit code of the loop. */
export const keepClientRunning = (client: Client): Effect.Effect<number> =>
	Effect.gen(function* () {
		for (let restarts = 0; ; restarts += 1) {
			while (!(yield* client.serverUp)) yield* client.pause(SERVER_POLL);

			const [ran, exit] = yield* Effect.timed(client.run);

			yield* client.log(`[loop] client exited with ${Exit.$match(exit, { Exited: ({ code }) => code, Signalled: ({ signal }) => -signal })}`);

			if (Duration.isGreaterThanOrEqualTo(ran, STEADY_RUN)) restarts = 0;
			const verdict = verdictOn(exit, restarts);

			if (Verdict.$is("Stop")(verdict)) {
				if (verdict.breach) yield* client.recordBreach(verdict.code);

				return verdict.code;
			}

			if (Verdict.$is("GiveUp")(verdict)) {
				yield* client.log("[loop] too many crashes; giving up");

				return 1;
			}

			yield* client.pause(RESTART_PAUSE);
		}
	});

/** One run of the client: `prepare` its command, then `start` it. A failed preparation (a stale jar, a missing launcher file) ends the run as a crash with code 1 and a line in the log, as the Python loop sees its hidden-client process fail, so the restart policy applies. */
export const preparedRun = <Plan, Failure extends { readonly message: string }>(
	prepare: Effect.Effect<Plan, Failure>,
	start: (plan: Plan) => Effect.Effect<Exit>,
	log: (line: string) => Effect.Effect<void>,
): Effect.Effect<Exit> =>
	prepare.pipe(
		Effect.flatMap(start),
		Effect.catch((failure) => Effect.as(log(`[loop] ${failure.message}`), Exit.Exited({ code: 1 }))),
	);

/** Appends to `path`; past LOG_LIMIT bytes the file becomes `path.1`, and each older one moves up, LOG_KEEP in all. */
export const appendRotating = (path: string, chunk: string | Uint8Array): void => {
	appendFileSync(path, chunk);

	if (statSync(path).size <= LOG_LIMIT) return;

	for (let at = LOG_KEEP; at > 1; at -= 1) if (existsSync(`${path}.${at - 1}`)) renameSync(`${path}.${at - 1}`, `${path}.${at}`);

	renameSync(path, `${path}.1`);
};

/** The resident memory in MB of the process `root` and everything below it, from `ps -A -o pid=,ppid=,rss=` rows. */
export const treeRssMb = (rows: string, root: number): number => {
	const processes = rows
		.split("\n")
		.map((row) => row.trim().split(/\s+/).map(Number))
		.filter((fields) => fields.length === 3 && fields.every(Number.isFinite));

	const tree = new Set([root]);

	for (let grew = true; grew;) {
		grew = false;

		for (const [pid = 0, parent = 0] of processes) {
			if (tree.has(parent) && !tree.has(pid)) {
				tree.add(pid);
				grew = true;
			}
		}
	}

	return processes.filter(([pid = 0]) => tree.has(pid)).reduce((sum, [, , rss = 0]) => sum + rss, 0) / 1024;
};

const processRows = (): Promise<string> => new Response(Bun.spawn(["ps", "-A", "-o", "pid=,ppid=,rss="], { stdout: "pipe" }).stdout).text();

const watchRss = (path: string, pid: number) =>
	Effect.gen(function* () {
		if (existsSync(path) && statSync(path).size > RSS_LOG_LIMIT)
			writeFileSync(
				path,
				readFileSync(path, "utf8")
					.split(/(?<=\n)/)
					.slice(-2000)
					.join(""),
			);

		const rss = treeRssMb(yield* Effect.promise(processRows), pid);

		appendFileSync(path, `${isoLocalOffset(new Date(yield* Clock.currentTimeMillis)).slice(0, 19)} rss_mb=${rss.toFixed(0)}\n`);
	}).pipe(Effect.repeat(Schedule.spaced(RSS_EVERY)), Effect.delay(RSS_EVERY), Effect.asVoid);

const reachable = (host: string, port: number): Effect.Effect<boolean> =>
	Effect.callback<boolean>((resume) => {
		const socket = net.createConnection({ host, port, timeout: 2000 });

		const answer = (up: boolean) => (): void => {
			socket.destroy();
			resume(Effect.succeed(up));
		};

		socket.once("connect", answer(true));
		socket.once("error", answer(false));
		socket.once("timeout", answer(false));

		return Effect.sync(() => socket.destroy());
	});

/** The guard, started in a session of its own with its output into the rotating log, until it exits; interrupted, it gets SIGTERM and the guard kills the game's process group. */
export const runGuard = (argv: ReadonlyArray<string>, cwd: string, log: string, rssLog: string): Effect.Effect<Exit> =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const [program = "", ...args] = argv;
			const child = spawn(program, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });

			for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => appendRotating(log, chunk));

			const exited = new Promise<Exit>((done) =>
				child.once("exit", (code, signal) => done(signal === null ? Exit.Exited({ code: code ?? 0 }) : Exit.Signalled({ signal: constants.signals[signal] }))),
			);

			return { child, exited };
		}),
		({ child, exited }) => Effect.promise(() => exited).pipe(Effect.raceFirst(watchRss(rssLog, child.pid ?? 0).pipe(Effect.andThen(Effect.never)))),
		({ child, exited }) => Effect.promise(async () => (child.exitCode === null && child.signalCode === null ? (child.kill("SIGTERM"), void (await exited)) : undefined)),
	);

if (import.meta.main) {
	const command = Command.make("client-loop", {}, () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const sets = yield* Sets;
			const name = yield* sets.selectedName;
			const set = yield* sets.named(name);
			const run = join(CHECKOUT, "run", set.isDefault ? "" : `client/${set.player}`);
			const logs = join(run, "logs");
			const log = join(logs, "client.log");
			const instance = set.isDefault ? "sodium-min" : join(run, "instance");

			yield* fs.makeDirectory(logs, { recursive: true });
			yield* fs.writeFileString(log, "", { flag: "a" });

			const note = (line: string) => Effect.sync(() => appendRotating(log, line));

			const client: Client = {
				serverUp: Effect.flatMap(sets.server(name), (address) => reachable(address.host, address.port)).pipe(Effect.orDie),
				run: preparedRun(
					guardPlan(CHECKOUT, instance, "world", { deadlineMs: 0, sampleMs: GUARD_TICK_MS, handshakeMs: 30_000 }).pipe(
						Effect.provideService(Sets, sets),
						Effect.provideService(FileSystem.FileSystem, fs),
					),
					(plan) => runGuard(plan.argv, plan.cwd, log, join(logs, "client-rss.log")),
					(line) => note(`${line}\n`),
				),
				log: (line) => note(`${line}\n`),
				recordBreach: (code) =>
					Effect.sync(() => {
						const tail = existsSync(log) ? readFileSync(log, "utf8").trimEnd().split(/\r?\n/).slice(-40) : [];

						writeFileSync(join(run, "guard-breach.json"), JSON.stringify({ exit_code: code, at: isoLocalOffset(new Date()), log_tail: tail }, null, 1));
					}),
				pause: (duration) => Effect.sleep(duration),
			};

			process.exitCode = yield* keepClientRunning(client);
		}).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env))),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
