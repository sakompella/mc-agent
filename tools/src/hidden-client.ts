import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { Clock, Effect, FileSystem, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { stamp } from "./local-time.ts";
import { buildLaunch } from "./make-launch-cmd.ts";
import { clientGcLog, Sets } from "./site.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

const TOOL = "hidden-client";

const BRIDGE_JAR = "mod/build/libs/lamo-0.1.0.jar";

const HIDDEN_JVM = ["-Djava.awt.headless=true", "-Dapple.awt.UIElement=true", "-Dlamo.hidden=true"];

export type Stage = "title" | "world";

/** How long the guard lets each stage run, in ms. */
const DEADLINE_MS: Readonly<Record<Stage, number>> = { title: 25_000, world: 40_000 };

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** The client's launch command made hidden: headless, a 320x240 window, handshake file named, no fullscreen. The `title` stage does not quick-play into a server. */
export const hiddenCommand = (command: ReadonlyArray<string>, stage: Stage, handshake: string) =>
	Effect.gen(function* () {
		if (!command.includes("-XstartOnFirstThread")) return yield* fail(TOOL, "launch command lacks -XstartOnFirstThread");

		const [java = "", ...rest] = command;
		const hidden = [java, ...HIDDEN_JVM, `-Dlamo.handshake=${handshake}`, ...rest];

		for (const [flag, size] of [
			["--width", "320"],
			["--height", "240"],
		] as const) {
			const at = hidden.indexOf(flag);

			if (at < 0) return yield* fail(TOOL, `launch command lacks ${flag}`);

			hidden[at + 1] = size;
		}

		if (hidden.includes("--fullscreen")) return yield* fail(TOOL, "launch command asks for fullscreen");

		if (stage === "title") {
			const at = hidden.indexOf("--quickPlayMultiplayer");

			if (at < 0) return yield* fail(TOOL, "launch command lacks --quickPlayMultiplayer");

			hidden.splice(at, 2);
		}

		return hidden;
	});

/** Java's @argfile text for `args`: each one in double quotes, a backslash or quote escaped, one per line. */
export const argumentFile = (args: ReadonlyArray<string>): string => `${args.map((arg) => `"${arg.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`).join("\n")}\n`;

export interface GuardOptions {
	/** 0 means no deadline, for long runs. */
	readonly deadlineMs?: number;
	readonly sampleMs?: number;
	readonly handshakeMs: number;
}

/** The guard's command line and the directory to run it in. */
export interface GuardPlan {
	readonly argv: ReadonlyArray<string>;
	readonly cwd: string;
}

/** The guard command for `instance` (a name under client/, or a path), after checking its mod jar is the one just built. A named set's handshake, argument and guard files carry its player's name: several players' clients may run from one checkout. */
export const guardPlan = (root: string, instance: string, stage: Stage, options: GuardOptions) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const sets = yield* Sets;
		const set = yield* Effect.flatMap(sets.selectedName, sets.named);
		const target = resolve(root, "client", instance);
		const bridgeJar = join(root, BRIDGE_JAR);
		const jars = (yield* fs.readDirectory(join(target, "mods")).pipe(Effect.orElseSucceed(() => []))).filter((name) => /^lamo.*\.jar$/.test(name));
		const [only] = jars;

		if (
			jars.length !== 1 ||
			only === undefined ||
			sha256(yield* fs.readFile(join(target, "mods", only))) !== sha256(yield* fs.readFile(bridgeJar).pipe(Effect.orElseSucceed(() => new Uint8Array())))
		) {
			return yield* fail(TOOL, `${target}/mods must hold exactly one lamo jar equal to ${bridgeJar}`);
		}

		const out = join(root, "logs/hidden-client");
		const when = stamp(new Date(yield* Clock.currentTimeMillis));
		const tag = set.isDefault ? "" : `-${set.player}`;
		const handshake = join(out, `handshake-${stage}-${when}${tag}`);
		const launch = yield* buildLaunch(root, target, { username: set.player, gcLog: clientGcLog(root, set) });
		const hidden = yield* hiddenCommand(launch, stage, handshake);

		yield* fs.makeDirectory(out, { recursive: true });

		const argumentsPath = join(out, `launch-${stage}${tag}.args`);
		const command = set.clientLauncher === undefined ? hidden : [set.clientLauncher, `@${argumentsPath}`];

		if (set.clientLauncher !== undefined) yield* fs.writeFileString(argumentsPath, argumentFile(hidden.slice(1)));

		return {
			cwd: target,
			argv: [
				join(root, "tools/guard/guard"),
				"--deadline-ms",
				String(options.deadlineMs ?? DEADLINE_MS[stage]),
				...(options.sampleMs === undefined || options.sampleMs === 0 ? [] : ["--sample-ms", String(options.sampleMs)]),
				"--handshake-file",
				handshake,
				"--handshake-ms",
				String(options.handshakeMs),
				"--log",
				join(out, `guard-${stage}-${when}${tag}.jsonl`),
				"--",
				...command,
			],
		} satisfies GuardPlan;
	});

if (import.meta.main) {
	const command = Command.make(
		"hidden-client",
		{
			instance: Argument.String("instance"),
			stage: Argument.Literals("stage", ["title", "world"]),
			deadlineMs: Flag.Int("deadline-ms").pipe(Flag.optional, Flag.withDescription("0 = no deadline (long runs); default is 25 s title / 40 s world")),
			sampleMs: Flag.Int("sample-ms").pipe(Flag.optional, Flag.withDescription("guard tick; default 10 ms")),
			handshakeMs: Flag.Int("handshake-ms").pipe(Flag.withDefault(15_000)),
		},
		(args) =>
			Effect.gen(function* () {
				const plan = yield* guardPlan(CHECKOUT, args.instance, args.stage, {
					deadlineMs: Option.getOrUndefined(args.deadlineMs),
					sampleMs: Option.getOrUndefined(args.sampleMs),
					handshakeMs: args.handshakeMs,
				});

				const [program = "", ...rest] = plan.argv;
				const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
				const handle = yield* spawner.spawn(ChildProcess.make(program, rest, { cwd: plan.cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" }));

				process.exitCode = yield* handle.exitCode;
			}).pipe(Effect.scoped, Effect.provide(Sets.layer(CHECKOUT, process.env))),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
