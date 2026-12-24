import { createHash } from "node:crypto";
import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import { Clock, Effect, FileSystem, Option, Predicate, Schema } from "effect";
import { round } from "@lamo/core/python-numbers";
import { at, type Criterion, WORLD_KEY } from "./bench-tasks.ts";
import { UnexpectedReply } from "./replies.ts";
import { parseJson } from "./run-record.ts";
import { RunFailed, writeAtomic } from "./world-backup.ts";
import { lamo } from "./telemetry.ts";

/** A second world on the set's server beside the main world, which stays the lobby. The telemetry plugin creates, loads and unloads it. */
export const WORLD = "bench_task";

/** A task's dimensions are one lifecycle: the plugin creates, loads and unloads the trio together. */
export const TASK_DIMENSIONS = [WORLD, `${WORLD}_nether`, `${WORLD}_the_end`] as const;

/** The server's lock, and the world's id, which the server makes anew when it is missing. */
const SKIPPED = new Set(["session.lock", "uid.dat"]);

/** Blocks wide, centred on the start: about 800 blocks past what a 15-minute run can reach. */
const BORDER = 16_000;

/** Blocks round the start generated into the template, so the first frames do not wait for terrain. */
const PREGENERATED = 128;

const STEP = 4;

const CANDIDATE_SPACING = 48;

/** How far from the world spawn a start may be. */
const CANDIDATE_RADIUS = 240;

const LOAD_WAIT_MS = 120_000;

/** Blocks a side: at most 9 by 9 chunks, under the 256 one `forceload add` takes. */
const FORCELOAD_TILE = 128;

/** Blocks from a village's located point to the farthest of its buildings, its bell among them. */
const VILLAGE_REACH = 80;

/** A template: the saved world `<name>/world/` and this record, `<name>/template.json`. Templates Python made have 64-bit seeds, read exactly as bigints. */
export const Template = Schema.Struct({
	name: Schema.String,
	task: Schema.String,
	seed: Schema.Union([Schema.Int, Schema.BigInt]),
	start: Schema.Tuple([Schema.Int, Schema.Int]),
	sha256: Schema.String,
	built_at: Schema.String,
	paper: Schema.NullOr(Schema.String),
	scan: Schema.Record(Schema.String, Schema.NullOr(Schema.Number)),
});

export type Template = typeof Template.Type;

export class TemplateChanged extends Schema.TaggedError<TemplateChanged>()("TemplateChanged", { name: Schema.String, found: Schema.String, recorded: Schema.String }) {
	override get message(): string {
		return `template ${this.name} hashes to ${this.found.slice(0, 12)}, its record says ${this.recorded.slice(0, 12)}: make it again`;
	}
}

/** The set's Paper directory, as tools/mc.sh lays it out: `$MC_SERVER_DIR/server`, this checkout for a local server unless the set names one. */
export const serverDir = (root: string, configured: string | undefined): string => `${configured ?? root}/server`;

/** `MC_BENCH_TEMPLATES`, else `bench-templates` beside the set's server directory, which the sets on one host share. */
export const templatesDir = (server: string, configured: string | undefined): string => configured ?? `${server.split("/").slice(0, -2).join("/")}/bench-templates`;

const decodeTemplate = Schema.decodeUnknownEffect(Template);

export const loadTemplate = (name: string, root: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = `${root}/${name}/template.json`;

		if (!(yield* fs.exists(path))) return yield* new RunFailed({ reason: `no template ${name} in ${root}: make it with \`bun liveeval/src/cli.ts bench template ${name}\`` });

		const text = yield* fs.readFileString(path);
		const json = yield* Effect.try({ try: () => parseJson(text), catch: (error) => new RunFailed({ reason: `${path}: ${String(error)}` }) });

		return yield* decodeTemplate(json).pipe(Effect.mapError((error) => new RunFailed({ reason: `${path}: ${error.message}` })));
	});

const filesBelow = (root: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const below = yield* fs.readDirectory(root, { recursive: true });
		const files: Array<string> = [];

		for (const relative of below) {
			if (SKIPPED.has(relative.split("/").at(-1) ?? "")) continue;

			if ((yield* fs.stat(`${root}/${relative}`)).type === "File") files.push(relative);
		}

		return files.toSorted((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
	});

/** Of every file's path and bytes below `root`, in path order, except the server's lock and the world's id. */
export const treeSha256 = (root: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const digest = createHash("sha256");

		for (const relative of yield* filesBelow(root)) {
			digest.update(`${relative}\0`);
			digest.update(
				createHash("sha256")
					.update(yield* fs.readFile(`${root}/${relative}`))
					.digest(),
			);
		}

		return digest.digest("hex");
	});

const copyWorld = (source: string, target: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		yield* fs.remove(target, { recursive: true, force: true });

		for (const relative of yield* filesBelow(source)) {
			yield* fs.makeDirectory(`${target}/${relative}`.split("/").slice(0, -1).join("/"), { recursive: true });
			yield* fs.copyFile(`${source}/${relative}`, `${target}/${relative}`);
		}
	});

export const unload = lamo(`world unload ${WORLD} discard`);

/** Runs `copy` on the world's files as the server flushes them now. The server does not save meanwhile, so no file is copied half-written, and saves again after, however the copy ends. */
const whileNotSaving = <A, E, R>(copy: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		yield* send("save-off");
		yield* send("save-all flush");

		return yield* copy;
	}).pipe(Effect.ensuring(Effect.orDie(send("save-on"))));

/** Copies the task world's dimensions in the server's folder `server` into `to`, one folder each, as they are now (`whileNotSaving`). */
export const copyTaskWorld = (server: string, to: string) =>
	whileNotSaving(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;

			for (const dimension of TASK_DIMENSIONS) if (yield* fs.exists(`${server}/${dimension}`)) yield* copyWorld(`${server}/${dimension}`, `${to}/${dimension}`);
		}),
	);

/** Marks a 64-bit seed in a template's JSON text, which is written as its digits, as a template Python made has it. */
const BIG = "bigint:";

/**
 * Saves the task world, as it is now (`whileNotSaving`), as template `name` below `templates`, with `from`'s task, seed and start: a run on it starts from what this one left
 * (ADR-0048). Only the overworld is kept, as in every template. The copy replaces an earlier template of the name only once it is whole.
 */
export const saveTemplate = (from: Template, name: string, templates: string, server: string, now: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const world = `${templates}/${name}/world`;
		const copy = `${world}.new`;

		yield* whileNotSaving(copyWorld(`${server}/${WORLD}`, copy));
		const template: Template = { ...from, name, sha256: yield* treeSha256(copy), built_at: now };

		yield* fs.remove(world, { recursive: true, force: true });
		yield* fs.rename(copy, world);
		const text = JSON.stringify(template, (_key, value) => (Predicate.isBigInt(value) ? `${BIG}${value}` : value), 2).replace(new RegExp(`"${BIG}(-?\\d+)"`, "g"), "$1");

		yield* writeAtomic(`${templates}/${name}/template.json`, `${text}\n`);

		return template;
	});

/** Unloads the task world without saving, puts the dimensions `copyTaskWorld` kept in `from` over its folders, and loads it. The players must be out of the world first. */
export const loadTaskWorld = (from: string, server: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		yield* unload;

		for (const dimension of TASK_DIMENSIONS) {
			if (yield* fs.exists(`${from}/${dimension}`)) yield* copyWorld(`${from}/${dimension}`, `${server}/${dimension}`);
			else yield* fs.remove(`${server}/${dimension}`, { recursive: true, force: true });
		}

		yield* lamo(`world load ${WORLD}`);
	});

/**
 * Unloads the task world without saving, checks the template, copies it over the world's folder and loads it. The players must be out of
 * the world first. Fails with TemplateChanged, before anything is copied, when the template is not the one its record names.
 */
export const reset = (template: Template, templates: string, server: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const world = `${templates}/${template.name}/world`;
		const found = yield* treeSha256(world);

		if (found !== template.sha256) return yield* new TemplateChanged({ name: template.name, found, recorded: template.sha256 });
		yield* unload;
		yield* copyWorld(world, `${server}/${WORLD}`);

		for (const sibling of TASK_DIMENSIONS.slice(1)) yield* fs.remove(`${server}/${sibling}`, { recursive: true, force: true });
		yield* lamo(`world load ${WORLD}`);
	});

const send = (command: string): Effect.Effect<string, RconUnavailable, Rcon> => Rcon.use((rcon) => rcon.command(command));

export const passed = (reply: string): Effect.Effect<boolean, UnexpectedReply> => {
	if (reply.startsWith("Test passed")) return Effect.succeed(true);

	if (reply.startsWith("Test failed")) return Effect.succeed(false);

	return Effect.fail(new UnexpectedReply({ what: "a test result", reply }));
};

/** The area x0 z0 to x1 z1, ends included, in squares of at most `size` blocks a side. */
export const tiles = (x0: number, z0: number, x1: number, z1: number, size: number = FORCELOAD_TILE): Array<readonly [number, number, number, number]> =>
	Array.from({ length: Math.ceil((x1 - x0 + 1) / size) }, (_, i) => x0 + i * size).flatMap((tx) =>
		Array.from({ length: Math.ceil((z1 - z0 + 1) / size) }, (_, j) => z0 + j * size).map((tz) => [tx, tz, Math.min(tx + size - 1, x1), Math.min(tz + size - 1, z1)] as const),
	);

/** Force-loads the square of `radius` round x z in the task world, and waits until its corners are loaded. */
export const forceload = (x: number, z: number, radius: number) =>
	Effect.gen(function* () {
		for (const [x0, z0, x1, z1] of tiles(x - radius, z - radius, x + radius, z + radius)) {
			const reply = yield* send(`execute in ${WORLD_KEY} run forceload add ${x0} ${z0} ${x1} ${z1}`);

			if (!reply.startsWith("Marked") && !reply.startsWith("No chunks were marked")) return yield* new UnexpectedReply({ what: `forceload ${x0} ${z0} ${x1} ${z1}`, reply });
		}

		const corners = [-1, 1].flatMap((sx) => [-1, 1].map((sz) => [x + sx * radius, z + sz * radius] as const));
		const deadline = (yield* Clock.currentTimeMillis) + LOAD_WAIT_MS;

		while (true) {
			const loaded = yield* Effect.forEach(corners, ([cx, cz]) => Effect.flatMap(send(`execute in ${WORLD_KEY} if loaded ${cx} 0 ${cz}`), passed));

			if (loaded.every(Boolean)) return;

			if ((yield* Clock.currentTimeMillis) > deadline) return yield* new UnexpectedReply({ what: `the chunks round ${x} ${z} loaded in ${LOAD_WAIT_MS / 1000} s`, reply: "" });
			yield* Effect.sleep("500 millis");
		}
	});

export const release = send(`execute in ${WORLD_KEY} run forceload remove all`);

type Surface = Extract<Criterion, { readonly kind: "Surface" }>;

type Bell = Extract<Criterion, { readonly kind: "Bell" }>;

/** Open sky over dirt or grass at the start itself. */
const STANDABLE: Surface = { kind: "Surface", label: "standable", tag: "#minecraft:dirt", heightmap: "motion_blocking", within: 0, at_least: 1, at_most: null };

const met = (surface: Surface, count: number): boolean => count >= surface.at_least && (surface.at_most === null || count <= surface.at_most);

/** Python's `math.hypot` of two offsets. */
const hypot = (dx: number, dz: number): number => Math.hypot(dx, dz);

/** Offsets of the sampled columns within `radius`, the start first. */
export const columns = (radius: number, step: number = STEP): Array<readonly [number, number]> => {
	const from = -radius - (((radius % step) + step) % step);
	const span = Array.from({ length: Math.floor((radius - from) / step) + 1 }, (_, i) => from + i * step);

	return span
		.flatMap((dx) => span.map((dz) => [dx, dz] as const))
		.filter(([dx, dz]) => dx * dx + dz * dz <= radius * radius)
		.map((offset, index) => ({ offset, index }))
		.toSorted((left, right) => hypot(...left.offset) - hypot(...right.offset) || left.index - right.index)
		.map(({ offset }) => offset);
};

const columnTest = (x: number, z: number, heightmap: string, tag: string): string => `execute in ${WORLD_KEY} positioned ${x} 0 ${z} positioned over ${heightmap} if block ~ ~-1 ~ ${tag}`;

const LOCATED = /is at \[(-?\d+), [^,]+, (-?\d+)\]/;

const located = (reply: string, what: string): Effect.Effect<Option.Option<readonly [number, number]>, UnexpectedReply> => {
	const found = LOCATED.exec(reply);

	if (found !== null) return Effect.succeed(Option.some([Number(found[1]), Number(found[2])] as const));

	if (reply.includes("Could not find")) return Effect.succeed(Option.none());

	return Effect.fail(new UnexpectedReply({ what: `locate ${what}`, reply }));
};

/**
 * From x z to the nearest village bell, none when no village can hold one in `bell`'s range. The nearest village's chunks are generated
 * first: a point of interest is known only in generated chunks, and `locate poi` looks no farther than 256 blocks.
 */
const bellDistance = (x: number, z: number, bell: Bell) =>
	Effect.gen(function* () {
		const village = yield* Effect.flatMap(send(`execute in ${WORLD_KEY} positioned ${x} 64 ${z} run locate structure #minecraft:village`), (reply) => located(reply, "village"));

		if (Option.isNone(village)) return Option.none<number>();
		const [vx, vz] = village.value;
		const far = hypot(x - vx, z - vz);

		if (far < bell.nearest - VILLAGE_REACH || far > bell.farthest + VILLAGE_REACH) return Option.none<number>();
		yield* forceload(vx, vz, VILLAGE_REACH);

		const bells = yield* Effect.forEach(
			[
				[x, z],
				[vx, vz],
			] as const,
			([px, pz]) => Effect.flatMap(send(`execute in ${WORLD_KEY} positioned ${px} 64 ${pz} run locate poi minecraft:meeting`), (reply) => located(reply, "bell")),
		).pipe(Effect.ensuring(Effect.ignore(release)));

		const distances = bells.flatMap((found) => Option.toArray(found)).map(([bx, bz]) => hypot(x - bx, z - bz));

		return distances.length === 0 ? Option.none<number>() : Option.some(Math.min(...distances));
	});

/** How far from a player the server sends chunks: its view distance and the chunk the player stands in, in blocks. */
export const sight = (properties: string): number => {
	const line = properties.split("\n").find((each) => each.startsWith("view-distance="));

	return (Number(line?.slice("view-distance=".length) ?? "10") + 1) * 16;
};

/** What the criteria found with x z as the start, none when one is not met. Bells are asked first, before anything is loaded. */
const scan = (x: number, z: number, criteria: ReadonlyArray<Criterion>, sightBlocks: number) =>
	Effect.gen(function* () {
		const found: Record<string, number | null> = {};

		for (const bell of criteria.filter((criterion): criterion is Bell => criterion.kind === "Bell")) {
			const distance = yield* bellDistance(x, z, bell);

			if (Option.isNone(distance) || distance.value < Math.max(bell.nearest, sightBlocks + 1) || distance.value > bell.farthest) return Option.none<Record<string, number | null>>();
			found[bell.label] = round(distance.value, 0);
			found["sight"] = sightBlocks;
		}

		const surfaces = [STANDABLE, ...criteria.filter((criterion): criterion is Surface => criterion.kind === "Surface")];

		yield* forceload(x, z, Math.max(...surfaces.map((surface) => surface.within)) + 16);

		const counted = yield* Effect.gen(function* () {
			if (!(yield* Effect.flatMap(send(columnTest(x, z, STANDABLE.heightmap, STANDABLE.tag)), passed))) return Option.none<Record<string, number>>();
			const kinds = [...new Map(surfaces.map((surface) => [`${surface.tag} ${surface.heightmap}`, surface])).values()];
			const reach = Math.max(...surfaces.map((surface) => surface.within));
			const seen: Array<{ readonly dx: number; readonly dz: number; readonly kind: Surface; readonly present: boolean }> = [];

			for (const [dx, dz] of columns(reach)) {
				for (const kind of kinds) seen.push({ dx, dz, kind, present: yield* Effect.flatMap(send(columnTest(x + dx, z + dz, kind.heightmap, kind.tag)), passed) });
			}

			return Option.some(
				Object.fromEntries(
					surfaces.map((surface) => [
						surface.label,
						seen.filter((each) => each.present && each.kind.tag === surface.tag && each.kind.heightmap === surface.heightmap && each.dx * each.dx + each.dz * each.dz <= surface.within ** 2).length,
					]),
				),
			);
		}).pipe(Effect.ensuring(Effect.ignore(release)));

		if (Option.isNone(counted) || !surfaces.every((surface) => met(surface, counted.value[surface.label] ?? 0))) return Option.none<Record<string, number | null>>();

		return Option.some({ ...found, ...counted.value });
	});

/** What every task world holds from its template on: the spawn on the start, the border round it, fixed weather, the area generated. */
const settleTemplate = (x: number, z: number) =>
	Effect.gen(function* () {
		for (const command of [
			at(x, z, "setworldspawn ~ ~ ~"),
			`execute in ${WORLD_KEY} run worldborder center ${x} ${z}`,
			`execute in ${WORLD_KEY} run worldborder set ${BORDER}`,
			`execute in ${WORLD_KEY} run gamerule advance_weather false`,
			`execute in ${WORLD_KEY} run weather clear`,
		]) {
			yield* send(command);
		}

		yield* forceload(x, z, PREGENERATED);
		yield* release;
	});

/** A world seed of two random 32-bit words: its sign from the high word's top bit, its size under 2^53, so every reader of the template holds it exactly. */
export const seedOf = (high: number, low: number): number => {
	const size = (high % 2 ** 21) * 2 ** 32 + low;

	return high >= 2 ** 31 ? -size : size;
};

export const randomSeed = Effect.sync(() => {
	const [high = 0, low = 0] = crypto.getRandomValues(new Uint32Array(2));

	return seedOf(high, low);
});

/** Draws worlds from `seeds` until one has a start that meets `criteria`, and saves it as template `name`. Every seed tried is a line in `root/scan.jsonl`. */
export const buildTemplate = (options: {
	readonly name: string;
	readonly task: string;
	readonly criteria: ReadonlyArray<Criterion>;
	readonly seeds: Iterable<number>;
	readonly root: string;
	readonly server: string;
	readonly paper: string | null;
	readonly tries: number;
	readonly now: Effect.Effect<string>;
}) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const sightBlocks = sight(yield* fs.readFileString(`${options.server}/server.properties`).pipe(Effect.orElseSucceed(() => "")));

		for (const seed of options.seeds) {
			const created = yield* lamo(`world create ${WORLD} ${seed}`);
			const spawn = created.spawn;

			if (spawn === undefined) return yield* new RunFailed({ reason: "/lamo world create named no spawn" });
			let start: readonly [number, number] | undefined;
			let report: Record<string, number | null> | undefined;

			for (const [cx, cz] of columns(CANDIDATE_RADIUS, CANDIDATE_SPACING)
				.slice(0, options.tries)
				.map(([dx, dz]) => [spawn.x + dx, spawn.z + dz] as const)) {
				const found = yield* scan(cx, cz, options.criteria, sightBlocks);

				if (Option.isSome(found)) {
					start = [cx, cz];
					report = found.value;
					break;
				}
			}

			const line = { template: options.name, task: options.task, seed, spawn, start: start ?? null, scan: report ?? null, at: yield* options.now };

			yield* fs.writeFileString(`${options.root}/scan.jsonl`, `${JSON.stringify(line)}\n`, { flag: "a" });

			if (start === undefined || report === undefined) {
				yield* Effect.logInfo(`seed ${seed}: no start within ${CANDIDATE_RADIUS} blocks of the spawn meets the criteria`);
				yield* unload;
				continue;
			}

			yield* Effect.logInfo(`seed ${seed}: start ${start[0]} ${start[1]}, ${JSON.stringify(report)}`);
			yield* settleTemplate(...start);
			yield* lamo(`world unload ${WORLD} save`);
			const world = `${options.root}/${options.name}/world`;

			yield* copyWorld(`${options.server}/${WORLD}`, world);
			const template: Template = { name: options.name, task: options.task, seed, start, sha256: yield* treeSha256(world), built_at: yield* options.now, paper: options.paper, scan: report };

			yield* fs.writeFileString(`${options.root}/${options.name}/template.json`, `${JSON.stringify(template, null, 2)}\n`);

			return template;
		}

		return yield* new RunFailed({ reason: `no seed met the criteria of ${options.task}` });
	});
