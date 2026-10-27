import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Redacted, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { type Environment, parseSettings, Sets, settingsFile, withEnvironment } from "../site.ts";

const TOOLS = resolve(dirname(import.meta.path), "..", "..");

const SECRET_KEY = /PASSWORD|TOKEN|SECRET/;

const Summary = Schema.Struct({
	settings: Schema.Record(Schema.String, Schema.String),
	player: Schema.String,
	server: Schema.Struct({ host: Schema.String, port: Schema.Int }),
	rconPort: Schema.Int,
	rconPasswordSha256: Schema.optional(Schema.String),
	bridgeUrl: Schema.String,
	bridgeTokenFile: Schema.String,
	serverSsh: Schema.Array(Schema.String),
	clientSsh: Schema.Array(Schema.String),
	serverDir: Schema.optional(Schema.String),
	clientDir: Schema.optional(Schema.String),
});

const Refused = Schema.Struct({ refused: Schema.Literal(true) });

const Report = Schema.Struct({
	names: Schema.Array(Schema.String),
	sets: Schema.Record(Schema.String, Schema.Union([Summary, Refused])),
});

type Report = Schema.Schema.Type<typeof Report>;

export interface Difference {
	readonly set: string;
	readonly field: string;
	readonly python: string;
	readonly typescript: string;
}

const PYTHON = `
import hashlib, json, os, shlex, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import site_env

root, environment = Path(sys.argv[2]), json.loads(sys.argv[3])
site_env.ROOT, site_env.SITE_ENV, site_env.SETS_DIR = root, root / "run" / "site.env", root / "run" / "sets"
os.environ.clear()
os.environ.update(environment)

def summary(name):
    try:
        os.environ["LAMO_SET"] = name
        found = site_env.named(name)
        host, port = site_env.server_address()
        settings = found.settings
        password = settings.get("MC_RCON_PASSWORD")
        return {
            "settings": settings,
            "player": found.player,
            "server": {"host": host, "port": port},
            "rconPort": int(settings.get("MC_RCON_PORT", "25575")),
            **({"rconPasswordSha256": hashlib.sha256(password.encode()).hexdigest()} if password is not None else {}),
            "bridgeUrl": found.bridge_url,
            "bridgeTokenFile": str(found.bridge_token_file),
            "serverSsh": shlex.split(settings.get("MC_SERVER_SSH", "")),
            "clientSsh": shlex.split(settings.get("MC_CLIENT_SSH", "")),
            **({"serverDir": settings["MC_SERVER_DIR"]} if "MC_SERVER_DIR" in settings else {}),
            **({"clientDir": settings["MC_CLIENT_DIR"]} if "MC_CLIENT_DIR" in settings else {}),
        }
    except (SystemExit, Exception):
        return {"refused": True}

names = site_env.names()
print(json.dumps({"names": names, "sets": {name: summary(name) for name in names}}))
`;

const pythonReport = (root: string, environment: Environment) =>
	Effect.gen(function* () {
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
		const output = yield* spawner.string(ChildProcess.make("python3", ["-c", PYTHON, TOOLS, root, JSON.stringify(environment)]));

		return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Report))(output);
	}).pipe(Effect.orDie);

const typescriptReport = (root: string, environment: Environment) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const sets = yield* Sets;
		const names = yield* sets.names;

		const summary = (name: string) =>
			Effect.gen(function* () {
				const set = yield* sets.named(name);
				const file = settingsFile(root, name);
				const text = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
				const settings = withEnvironment(yield* parseSettings(name, file, text), environment);

				return {
					settings: Object.fromEntries(settings),
					player: set.player,
					server: { host: set.serverHost, port: set.serverPort },
					rconPort: set.rconPort,
					rconPasswordSha256: set.rconPassword === undefined ? undefined : createHash("sha256").update(Redacted.value(set.rconPassword)).digest("hex"),
					bridgeUrl: set.bridgeUrl,
					bridgeTokenFile: set.bridgeTokenFile,
					serverSsh: set.serverSsh ?? [],
					clientSsh: set.clientSsh ?? [],
					serverDir: set.serverDir,
					clientDir: set.clientDir,
				};
			}).pipe(Effect.catchTag("ConfigInvalid", () => Effect.succeed({ refused: true as const })));

		const entries = yield* Effect.forEach(names, (name) => Effect.map(summary(name), (found) => [name, found] as const));

		return { names, sets: Object.fromEntries(entries) };
	}).pipe(Effect.provide(Sets.layer(root, environment)), Effect.orDie);

const show = (field: string, json: string | undefined): string => (SECRET_KEY.test(field) ? "<differs>" : (json ?? "absent"));

export const masked = (settings: Readonly<Record<string, string>>): Readonly<Record<string, string>> =>
	Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, SECRET_KEY.test(key) ? createHash("sha256").update(value).digest("hex").slice(0, 8) : value]));

const compareReports = (python: Report, typescript: Report): ReadonlyArray<Difference> => {
	const differences: Array<Difference> = [];

	if (JSON.stringify(python.names) !== JSON.stringify(typescript.names)) {
		differences.push({ set: "*", field: "names", python: JSON.stringify(python.names), typescript: JSON.stringify(typescript.names) });
	}

	for (const name of python.names) {
		const [old, now] = [python.sets[name], typescript.sets[name]];

		if (old === undefined || now === undefined || "refused" in old !== "refused" in now) {
			differences.push({ set: name, field: "refused", python: String(old === undefined || "refused" in old), typescript: String(now === undefined || "refused" in now) });
		} else if (!("refused" in old) && !("refused" in now)) {
			const [pythonView, typescriptView] = [
				{ ...old, settings: masked(old.settings) },
				{ ...now, settings: masked(now.settings) },
			];

			for (const field of new Set([...Object.keys(old), ...Object.keys(now)])) {
				const [was, is] = [JSON.stringify(new Map(Object.entries(pythonView)).get(field)), JSON.stringify(new Map(Object.entries(typescriptView)).get(field))];

				if (was !== is) differences.push({ set: name, field, python: show(field, was), typescript: show(field, is) });
			}
		}
	}

	return differences;
};

/** Where `site_env.py` and `site.ts` read different settings from the checkout at `root`, as `environment` overrides them. */
export const compareSets = (root: string, environment: Environment) =>
	Effect.gen(function* () {
		const [python, typescript] = yield* Effect.all([pythonReport(root, environment), typescriptReport(root, environment)]);

		return compareReports(python, typescript);
	});

if (import.meta.main) {
	const roots = process.argv.slice(2).filter((argument) => argument !== "--root");
	const checked = roots.length > 0 ? roots.map((root) => resolve(root)) : [resolve(TOOLS, "..")];
	const environments: ReadonlyArray<Environment> = [{}, { MC_SERVER_PORT: "1", MC_PLAYER: "someone", UNRELATED: "x" }];

	Effect.gen(function* () {
		let found = 0;

		for (const root of checked) {
			for (const environment of environments) {
				const differences = yield* compareSets(root, environment);

				found += differences.length;
				yield* Console.log(`${root} with ${Object.keys(environment).length} environment overrides: ${differences.length === 0 ? "same" : `${differences.length} differences`}`);

				for (const difference of differences) {
					yield* Console.log(`  ${difference.set} ${difference.field}: python ${difference.python}, typescript ${difference.typescript}`);
				}
			}
		}

		if (found > 0) process.exitCode = 1;
	}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
}
