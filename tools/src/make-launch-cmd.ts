import { homedir } from "node:os";
import { join } from "node:path";
import { Array as Arr, Console, Effect, FileSystem, Option, Predicate, Schema } from "effect";
import { Argument, Command } from "effect/cli";
import { Sets } from "./site.ts";
import * as shell from "./shell.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

const TOOL = "make-launch-cmd";

/** The Fabric version the client setup installs in `client/main/versions/`; its jar there is the vanilla client jar. */
export const VERSION = "fabric-1.21.11-0.19.5";

export const VANILLA = "1.21.11";

const OS = "osx";

const ARCH = "arm64";

/** The client's heap and JIT (docs/STACK.md, "Client"). The same flags are in client/linux/run.sh; change both together. */
export const CLIENT_JVM = ["-Xms64M", "-Xmx640M", "-XX:+UseParallelGC", "-XX:ParallelGCThreads=2", "-XX:TieredStopAtLevel=1", "-XX:TrimNativeHeapInterval=5000"];

const Rule = Schema.Struct({
	action: Schema.Literals(["allow", "disallow"]),
	os: Schema.optional(Schema.Struct({ name: Schema.optional(Schema.String), arch: Schema.optional(Schema.String) })),
	features: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
});

const Argument_ = Schema.Union([Schema.String, Schema.Struct({ rules: Schema.optional(Schema.Array(Rule)), value: Schema.Union([Schema.String, Schema.Array(Schema.String)]) })]);

const Library = Schema.Struct({
	name: Schema.String,
	rules: Schema.optional(Schema.Array(Rule)),
	downloads: Schema.optional(Schema.Struct({ artifact: Schema.optional(Schema.Struct({ path: Schema.String })) })),
});

const versionFields = {
	mainClass: Schema.String,
	libraries: Schema.Array(Library),
	arguments: Schema.Struct({ jvm: Schema.Array(Argument_), game: Schema.Array(Argument_) }),
};

/** The Fabric version JSON of the launcher's `versions/` folder, which adds to the vanilla one. */
export const FabricManifest = Schema.Struct(versionFields);

/** The vanilla version JSON, which also names the log configuration and the asset index. */
export const VanillaManifest = Schema.Struct({
	...versionFields,
	logging: Schema.Struct({ client: Schema.Struct({ file: Schema.Struct({ id: Schema.String }) }) }),
	assetIndex: Schema.Struct({ id: Schema.String }),
});

export type FabricManifest = Schema.Schema.Type<typeof FabricManifest>;

export type VanillaManifest = Schema.Schema.Type<typeof VanillaManifest>;

type Rules = ReadonlyArray<Schema.Schema.Type<typeof Rule>> | undefined;

type Features = Readonly<Record<string, boolean>>;

/** Whether the rules allow it on this OS and with these features: the last rule that matches decides, and no rules allow. */
export const rulesAllow = (rules: Rules, features: Features): boolean => {
	if (rules === undefined || rules.length === 0) return true;

	let allowed = false;

	for (const rule of rules) {
		const matches = (rule.os?.name ?? OS) === OS && (rule.os?.arch ?? ARCH) === ARCH && Object.entries(rule.features ?? {}).every(([feature, wanted]) => (features[feature] ?? false) === wanted);

		if (matches) allowed = rule.action === "allow";
	}

	return allowed;
};

const flatten = (args: FabricManifest["arguments"]["jvm"], features: Features): ReadonlyArray<string> =>
	args.flatMap((arg) => (Predicate.isString(arg) ? [arg] : rulesAllow(arg.rules, features) ? Arr.ensure(arg.value) : []));

const libraryPaths = (main: string, libraries: FabricManifest["libraries"]): ReadonlyArray<string> =>
	libraries
		.filter((library) => rulesAllow(library.rules, {}))
		.map((library) => {
			const artifact = library.downloads?.artifact;

			if (artifact !== undefined) return join(main, "libraries", artifact.path);

			const [group = "", name = "", version = ""] = library.name.split(":");

			return join(main, "libraries", group.replaceAll(".", "/"), name, version, `${name}-${version}.jar`);
		});

export interface LaunchInputs {
	readonly main: string;
	readonly java: string;
	readonly vanilla: VanillaManifest;
	readonly fabric: FabricManifest;
	readonly workDir: string;
	readonly server: string;
	readonly username: string;
	readonly gcLog: string;
}

/** The java command line of the Fabric client: what the version JSONs say, with this launcher's values filled in. */
export const launchCommand = (inputs: LaunchInputs): ReadonlyArray<string> => {
	const { main, vanilla, fabric } = inputs;
	const features = { is_quick_play_multiplayer: true, has_custom_resolution: true };
	const classpath = [...libraryPaths(main, vanilla.libraries), ...libraryPaths(main, fabric.libraries), join(main, "versions", VERSION, `${VERSION}.jar`)];
	const logConfig = join(main, "assets", "log_configs", vanilla.logging.client.file.id);

	const filled: ReadonlyArray<readonly [string, string]> = [
		["natives_directory", join(main, "bin", VERSION)],
		["launcher_name", "clef"],
		["launcher_version", "0.1"],
		["classpath", classpath.join(":")],
		["auth_player_name", inputs.username],
		["version_name", VERSION],
		["game_directory", inputs.workDir],
		["assets_root", join(main, "assets")],
		["assets_index_name", vanilla.assetIndex.id],
		["auth_uuid", "00000000-0000-0000-0000-000000000000"],
		["auth_access_token", "0"],
		["clientid", ""],
		["auth_xuid", ""],
		["version_type", "release"],
		["resolution_width", "854"],
		["resolution_height", "480"],
		["quickPlayMultiplayer", inputs.server],
		["path", logConfig],
	];

	const jvm = [...flatten(vanilla.arguments.jvm, features), ...flatten(fabric.arguments.jvm, features), `-Dlog4j.configurationFile=${logConfig}`];
	const game = [...flatten(vanilla.arguments.game, features), ...flatten(fabric.arguments.game, features)];
	const extraJvm = [...CLIENT_JVM, `-Xlog:gc*:file=${inputs.gcLog}:time,uptime,level,tags:filecount=3,filesize=10m`];

	return [inputs.java, ...extraJvm, ...jvm, fabric.mainClass, ...game].map((arg) => filled.reduce((text, [key, value]) => text.replaceAll(`\${${key}}`, value), arg));
};

const readManifest = <A, I>(main: string, version: string, manifest: Schema.Codec<A, I>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		const file = join(main, "versions", version, `${version}.json`);

		return yield* fs.readFileString(file).pipe(
			Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(manifest))),
			Effect.catch((error) => fail(TOOL, `${file}: ${error.message}`)),
		);
	});

export interface Overrides {
	/** HOST:PORT to quick-play into; the selected set's game server when not given. */
	readonly server?: string;
	/** The player's name; client/player_name.txt when not given. */
	readonly username?: string;
	/** Where the game logs its garbage collection; the checkout's run/logs/client-gc.log when not given. */
	readonly gcLog?: string;
}

const selectedServer = Effect.gen(function* () {
	const sets = yield* Sets;
	const address = yield* Effect.flatMap(sets.selectedName, sets.server);

	return `${address.host}:${address.port}`;
});

/** The command for the game directory `workDir`, from the version JSONs installed under `root`/client/main. */
export const buildLaunch = (root: string, workDir: string, overrides: Overrides = {}) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const main = join(root, "client", "main");
		const server = overrides.server ?? (yield* selectedServer);

		return launchCommand({
			main,
			java: join(homedir(), "Library/Java/JavaVirtualMachines/temurin-21.0.9/Contents/Home/bin/java"),
			vanilla: yield* readManifest(main, VANILLA, VanillaManifest),
			fabric: yield* readManifest(main, VERSION, FabricManifest),
			workDir,
			server,
			username: overrides.username ?? (yield* fs.readFileString(join(root, "client", "player_name.txt")).pipe(Effect.catch((error) => fail(TOOL, error.message)))).trim(),
			gcLog: overrides.gcLog ?? join(root, "run", "logs", "client-gc.log"),
		});
	});

if (import.meta.main) {
	const command = Command.make("make-launch-cmd", { instance: Argument.String("instance").pipe(Argument.optional) }, ({ instance }) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;

			if (Option.isSome(instance)) return yield* Console.log(shell.join(yield* buildLaunch(CHECKOUT, join(CHECKOUT, "client", instance.value))));

			const template = shell
				.join(yield* buildLaunch(CHECKOUT, "<WORK_DIR>", { server: "<SERVER>" }))
				.replaceAll("'<WORK_DIR>'", "<WORK_DIR>")
				.replaceAll("'<SERVER>'", "<SERVER>");

			yield* fs.writeFileString(join(CHECKOUT, "client", "launch_cmd.txt"), `${template}\n`);
			yield* Console.log(template);
		}).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env))),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
