import { join, resolve } from "node:path";
import { Console, Effect, FileSystem, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { download, type Mod, readMods, sha512 } from "./client-mods.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

const BRIDGE_JAR = "mod/build/libs/lamo-0.1.0.jar";

/** The client instances by name: their bridge port and the keys of the mods they hold. */
export const INSTANCE_NAMES = ["sodium-min"] as const;

export type InstanceName = (typeof INSTANCE_NAMES)[number];

export const INSTANCES = {
	"sodium-min": { port: 8766, mods: ["sodium", "lithium", "kotlin", "spark", "fabric-api"] },
} as const satisfies { readonly [name in InstanceName]: { readonly port: number; readonly mods: ReadonlyArray<string> } };

/** Where an instance goes and with which bridge settings, when not at its default place. */
export interface Placement {
	readonly dest?: string;
	readonly port?: number;
	readonly tokenFile?: string;
	readonly fpsLimit?: number;
}

interface InstanceConfig {
	port: number;
	token_file: string;
	allow: string[];
	render_on_demand?: null;
}

/** The mod from client/_mods_cache, downloaded into it first when missing. */
const cached = (client: string, mod: Mod) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = join(client, "_mods_cache", mod.file);

		if (!(yield* fs.exists(path))) {
			const data = yield* download(mod);

			yield* fs.makeDirectory(join(client, "_mods_cache"), { recursive: true });
			yield* fs.writeFile(path, data);

			return data;
		}

		const data = yield* fs.readFile(path);

		return sha512(data) === mod.sha512 ? data : yield* fail("client", `sha512 mismatch for ${mod.file}`);
	});

/** Writes the instance `name`: its mods, the bridge jar, options.txt and config/lamo.json. Nothing is launched. */
export const buildInstance = (root: string, name: InstanceName, placement: Placement = {}) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		if (placement.fpsLimit !== undefined && (!Number.isInteger(placement.fpsLimit) || placement.fpsLimit < 10 || placement.fpsLimit > 250)) {
			return yield* fail("setup-instances", "--fps-limit must be an integer between 10 and 250");
		}

		const client = join(root, "client");
		const instance = INSTANCES[name];
		const table = yield* readMods(client);
		const target = placement.dest ?? join(client, name);

		yield* fs.remove(join(target, "mods"), { recursive: true, force: true });
		yield* fs.makeDirectory(join(target, "mods"), { recursive: true });
		yield* fs.makeDirectory(join(target, "config"), { recursive: true });

		for (const key of instance.mods) {
			const mod = table[key];

			if (mod === undefined) return yield* fail("client", `mods.json has no ${key}`);

			yield* fs.writeFile(join(target, "mods", mod.file), yield* cached(client, mod));
		}

		yield* fs.copyFile(join(root, BRIDGE_JAR), join(target, "mods", "lamo-0.1.0.jar"));
		const template = yield* fs.readFileString(join(client, "options.template.txt"));
		const options = placement.fpsLimit === undefined ? template : template.replace(/^maxFps:.*$/m, `maxFps:${placement.fpsLimit}`);

		const config: InstanceConfig = {
			port: placement.port ?? instance.port,
			token_file: placement.tokenFile ?? join(root, "run", "bridge-token"),
			allow: ["127.0.0.0/8", "::1"],
		};

		if (placement.fpsLimit !== undefined) config.render_on_demand = null;

		yield* fs.writeFileString(join(target, "options.txt"), options);
		yield* fs.writeFileString(join(target, "config", "lamo.json"), `${JSON.stringify(config, null, 2)}\n`);
	});

export const setupInstances = (root: string) =>
	Command.make(
		"setup-instances",
		{
			instance: Flag.Literals("instance", INSTANCE_NAMES).pipe(Flag.optional, Flag.withDescription("build only this instance")),
			dest: Flag.String("dest").pipe(Flag.optional, Flag.withDescription("build it here instead of client/<instance>")),
			fpsLimit: Flag.Int("fps-limit").pipe(Flag.optional, Flag.withDescription("draw continuously at this FPS cap, 10 to 250; default: on-demand drawing")),
			port: Flag.Int("port").pipe(Flag.optional, Flag.withDescription("its bridge port instead of the table's")),
			tokenFile: Flag.String("token-file").pipe(Flag.optional, Flag.withDescription("its bridge token file instead of run/bridge-token")),
		},
		(flags) =>
			Effect.gen(function* () {
				const placement = {
					dest: Option.getOrUndefined(Option.map(flags.dest, (path) => resolve(path))),
					port: Option.getOrUndefined(flags.port),
					fpsLimit: Option.getOrUndefined(flags.fpsLimit),
					tokenFile: Option.getOrUndefined(Option.map(flags.tokenFile, (path) => resolve(path))),
				};

				if (Option.isNone(flags.instance)) {
					if (Object.values(placement).some((value) => value !== undefined)) return yield* fail("setup-instances", "--dest, --port, --token-file and --fps-limit need --instance");

					for (const name of INSTANCE_NAMES) {
						yield* buildInstance(root, name);
						yield* Console.log("built", name);
					}

					return;
				}

				if (placement.port !== undefined && (placement.port < 1 || placement.port > 65_535)) return yield* fail("setup-instances", "--port must be between 1 and 65535");

				yield* buildInstance(root, flags.instance.value, placement);
				yield* Console.log("built", flags.instance.value);
			}).pipe(Effect.provide(FetchHttpClient.layer)),
	);

if (import.meta.main) runTool(Command.run(setupInstances(CHECKOUT), { version: "0.0.0" }));
