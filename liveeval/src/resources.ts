import { dirname } from "node:path";
import { Bridge } from "@lamo/tools/bridge";
import { Rcon } from "@lamo/tools/rcon";
import { parseWindow } from "@lamo/tools/tick-query";
import { Clock, Effect, Fiber, FileSystem, Option, Ref, Schedule, Schema, type Scope } from "effect";
import { round } from "@lamo/core/python-numbers";
import { GameConnection } from "./game.ts";
import { CLIENT_GC_LOG, type Frames, type PartName, type PartUse, type Pressure, RESOURCES, type ResourceSample, type ResourcesSummary, summarize } from "./resource-record.ts";

/** Clock ticks a second in /proc's CPU times (USER_HZ, 100 on the Linux hosts this runs on). */
const USER_HZ = 100;

const TICK_WINDOW = "5 seconds";

/** The display server's processes by name; Nix wraps cage as `.cage-wrapped`. */
const DISPLAY = /^(\.cage-wrapped|cage|Xwayland)$/;

/** Where the recorder reads the host: /proc, the cgroup v2 tree, and the crun state of the checkout's sandbox launcher (its runtime directory, `LAUNCHER_STATE` in sandbox/src/launcher.ts). */
export interface Roots {
	readonly proc: string;
	readonly cgroup: string;
	readonly crun: string;
}

export const hostRoots = (checkout: string): Roots => ({ proc: "/proc", cgroup: "/sys/fs/cgroup", crun: `${checkout}/sandbox/.podman/run/crun` });

/** What the recorder samples: the set's client and server by their pid files when they run on this host, and the agent's runtime once it started. */
export interface Targets {
	readonly clientPidFile: string | undefined;
	readonly serverPidFile: string | undefined;
	/** The agent's runtime process, which holds the broker, and the workspace its sandbox containers mount; null for a human, and before the agent starts. */
	readonly agent: Effect.Effect<{ readonly pid: number; readonly workspace: string } | null>;
}

/** A part's processes: the cgroups they have to themselves, or their pids. */
type Place = { readonly cgroups: ReadonlyArray<string> } | { readonly pids: ReadonlyArray<number> };

interface Counters {
	readonly cpuUsec: number;
	readonly memoryBytes: number;
	readonly pressureUsec: Pressure | null;
}

/** A part's cumulative counters, by cgroup path or pid. */
type PartReading = ReadonlyMap<string, Counters>;

export interface Reading {
	readonly at: number;
	readonly host: { readonly busy: number; readonly total: number; readonly cpus: number; readonly load1: number; readonly pressureUsec: Pressure };
	readonly parts: Readonly<Record<PartName, PartReading | null>>;
}

const afterName = (stat: string): ReadonlyArray<string> => stat.slice(stat.lastIndexOf(")") + 2).split(" ");

const nameOf = (stat: string): string => stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));

const cpuUsecOf = (stat: string): number => {
	const fields = afterName(stat);

	return ((Number(fields[11]) + Number(fields[12])) * 1_000_000) / USER_HZ;
};

const sessionOf = (stat: string): number => Number(afterName(stat)[3]);

const matched = (pattern: RegExp, text: string): number => Number(pattern.exec(text)?.[1] ?? Number.NaN);

const someTotal = (pressure: string): number => matched(/^some .*total=(\d+)$/m, pressure);

const ints = (text: string): ReadonlyArray<number> =>
	text
		.split(/\s+/)
		.filter((word) => /^\d+$/.test(word))
		.map(Number);

const CrunConfig = Schema.fromJsonString(Schema.Struct({ mounts: Schema.Array(Schema.Struct({ destination: Schema.String, source: Schema.optional(Schema.String) })) }));

const CrunStatus = Schema.fromJsonString(Schema.Struct({ "cgroup-path": Schema.String }));

const Stats = Schema.Struct({
	mean_fps: Schema.Number,
	frame_time_max_ms: Schema.Number,
	loop_mean_fps: Schema.optional(Schema.Number),
	loop_frame_time_p99_ms: Schema.optional(Schema.Number),
	loop_frame_time_max_ms: Schema.optional(Schema.Number),
});

const tenth = (value: number | undefined): number | null => (value === undefined ? null : round(value, 1));

const perSecond = (before: number, after: number, seconds: number): number => (after - before) / seconds;

const pressureRate = (before: Pressure, after: Pressure, seconds: number): Pressure => ({
	cpu: round(perSecond(before.cpu, after.cpu, seconds) / 1000, 1),
	memory: round(perSecond(before.memory, after.memory, seconds) / 1000, 1),
	io: round(perSecond(before.io, after.io, seconds) / 1000, 1),
});

/** A part's use between two readings: the CPU of the cgroups or processes in both, the memory of those in the later one, and the highest pressure of any. */
const useOf = (before: PartReading, after: PartReading, seconds: number): PartUse | null => {
	if (after.size === 0) return null;
	let cpuUsec = 0;
	let pressure: Pressure | null = null;

	for (const [key, now] of after) {
		const then = before.get(key);

		if (then === undefined) continue;
		cpuUsec += now.cpuUsec - then.cpuUsec;

		if (now.pressureUsec !== null && then.pressureUsec !== null) {
			const rate = pressureRate(then.pressureUsec, now.pressureUsec, seconds);

			pressure = pressure === null ? rate : { cpu: Math.max(pressure.cpu, rate.cpu), memory: Math.max(pressure.memory, rate.memory), io: Math.max(pressure.io, rate.io) };
		}
	}

	const memoryBytes = [...after.values()].reduce((total, counters) => total + counters.memoryBytes, 0);

	return { cpu: round(cpuUsec / seconds / 1_000_000, 3), memory_mb: round(memoryBytes / 2 ** 20, 1), pressure };
};

/** The sample of the time between two readings, with the client's frames and the server's tick window read in it. */
export const sampleOf = (before: Reading, after: Reading, frames: Frames | null, tick: ResourceSample["tick"]): ResourceSample => {
	const seconds = (after.at - before.at) / 1000;

	const part = (name: PartName): PartUse | null => {
		const then = before.parts[name];
		const now = after.parts[name];

		return then === null || now === null ? null : useOf(then, now, seconds);
	};

	return {
		at: after.at,
		host: {
			cpus: after.host.cpus,
			load1: after.host.load1,
			busy: round((after.host.busy - before.host.busy) / Math.max(after.host.total - before.host.total, 1), 3),
			pressure: pressureRate(before.host.pressureUsec, after.host.pressureUsec, seconds),
		},
		parts: { client: part("client"), display: part("display"), server: part("server"), broker: part("broker"), sandbox: part("sandbox") },
		frames,
		tick,
	};
};

/** Reads the parts of `targets` under `roots`. The client and server are found once; the agent's runtime and its containers at every reading, since they start after the recorder and forks come and go. */
export const sampler = (roots: Roots, targets: Targets) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const text = (path: string): Effect.Effect<Option.Option<string>> => Effect.option(fs.readFileString(path));
		const proc = (pid: number, file: string) => text(`${roots.proc}/${pid}/${file}`);

		const pidIn = (file: string | undefined) =>
			Effect.map(file === undefined ? Effect.succeed(Option.none<string>()) : text(file), (found) =>
				Option.filter(
					Option.map(found, (content) => Number(content.trim())),
					Number.isInteger,
				),
			);

		/** The pids' own cgroup: the one `pid` is in, when every process in it is one of `pids`. */
		const placeOf = (pid: number, pids: ReadonlyArray<number>) =>
			Effect.gen(function* () {
				const path = Option.flatMap(yield* proc(pid, "cgroup"), (content) => Option.fromNullishOr(/^0::(\S+)$/m.exec(content)?.[1]));

				if (Option.isNone(path)) return { pids };
				const members = ints(Option.getOrElse(yield* text(`${roots.cgroup}${path.value}/cgroup.procs`), () => ""));

				return members.length > 0 && members.every((member) => pids.includes(member)) ? { cgroups: [path.value] } : { pids };
			});

		/**
		 * The client is what client/linux/run.sh counts as the set's: the session of the cage in its pid file, and what runs with the set's
		 * directory as its XDG_RUNTIME_DIR (the D-Bus daemon leaves the session). Its display is cage and Xwayland.
		 */
		const clientPlaces = Effect.gen(function* () {
			const cage = yield* pidIn(targets.clientPidFile);

			if (Option.isNone(cage) || targets.clientPidFile === undefined) return { client: undefined, display: undefined };
			const runtimeDir = `XDG_RUNTIME_DIR=${dirname(targets.clientPidFile)}`;
			const entries = (yield* Effect.orElseSucceed(fs.readDirectory(roots.proc), () => [])).filter((entry) => /^\d+$/.test(entry));

			const members = yield* Effect.forEach(entries, (entry) =>
				Effect.gen(function* () {
					const stat = yield* proc(Number(entry), "stat");

					if (Option.isNone(stat)) return [];
					const ours = sessionOf(stat.value) === cage.value || Option.exists(yield* proc(Number(entry), "environ"), (environ) => environ.split("\0").includes(runtimeDir));

					return ours ? [{ pid: Number(entry), name: nameOf(stat.value) }] : [];
				}),
			);

			const found = members.flat();

			if (found.length === 0) return { client: undefined, display: undefined };

			return {
				client: yield* placeOf(
					cage.value,
					found.map((member) => member.pid),
				),
				display: { pids: found.flatMap((member) => (DISPLAY.test(member.name) ? [member.pid] : [])) },
			};
		});

		const serverPlace = Effect.gen(function* () {
			const pid = yield* pidIn(targets.serverPidFile);

			return Option.isSome(pid) && Option.isSome(yield* proc(pid.value, "stat")) ? yield* placeOf(pid.value, [pid.value]) : undefined;
		});

		const { client, display } = yield* clientPlaces;
		const server = yield* serverPlace;
		const containers = new Map<string, string | null>();

		/** The cgroups of the launcher's containers that mount `workspace` at /work, from each container's crun `config.json` and `status`. */
		const sandboxCgroups = (workspace: string) =>
			Effect.gen(function* () {
				const canonical = yield* Effect.option(fs.realPath(workspace));

				if (Option.isNone(canonical)) return [];
				const ids = (yield* Effect.orElseSucceed(fs.readDirectory(roots.crun), () => [])).filter((id) => !id.startsWith("."));

				for (const id of ids.filter((each) => !containers.has(each))) {
					const config = Option.flatMap(yield* text(`${roots.crun}/${id}/config.json`), Schema.decodeUnknownOption(CrunConfig));
					const mounts = Option.isSome(config) && config.value.mounts.some((mount) => mount.destination === "/work" && mount.source === canonical.value);
					const status = mounts ? Option.flatMap(yield* text(`${roots.crun}/${id}/status`), Schema.decodeUnknownOption(CrunStatus)) : Option.none();

					containers.set(id, Option.getOrNull(Option.map(status, (found) => found["cgroup-path"].replace(/\/container$/, ""))));
				}

				return ids.flatMap((id) => Option.toArray(Option.fromNullishOr(containers.get(id))));
			});

		const counters = (place: Place): Effect.Effect<PartReading> =>
			Effect.gen(function* () {
				const read = new Map<string, Counters>();

				if ("cgroups" in place) {
					for (const path of place.cgroups) {
						const dir = `${roots.cgroup}${path}`;
						const [cpu, memory, ...pressures] = yield* Effect.forEach(["cpu.stat", "memory.current", "cpu.pressure", "memory.pressure", "io.pressure"], (file) => text(`${dir}/${file}`));

						if (cpu === undefined || Option.isNone(cpu)) continue;
						const [cpuPressure, memoryPressure, ioPressure] = pressures.map((pressure) => Option.getOrElse(Option.map(pressure, someTotal), () => Number.NaN));
						const known = [cpuPressure, memoryPressure, ioPressure].every((total) => total !== undefined && Number.isFinite(total));

						read.set(path, {
							cpuUsec: matched(/^usage_usec (\d+)$/m, cpu.value),
							memoryBytes: Option.getOrElse(Option.map(memory ?? Option.none(), Number), () => 0),
							pressureUsec: known ? { cpu: cpuPressure ?? 0, memory: memoryPressure ?? 0, io: ioPressure ?? 0 } : null,
						});
					}
				} else {
					for (const pid of place.pids) {
						const [stat, status] = yield* Effect.forEach(["stat", "status"], (file) => proc(pid, file));

						if (stat === undefined || Option.isNone(stat)) continue;

						const rssKb = Option.getOrElse(
							Option.map(status ?? Option.none(), (found) => matched(/^VmRSS:\s+(\d+) kB$/m, found)),
							() => 0,
						);

						read.set(String(pid), { cpuUsec: cpuUsecOf(stat.value), memoryBytes: (Number.isFinite(rssKb) ? rssKb : 0) * 1024, pressureUsec: null });
					}
				}

				return read;
			});

		const host = Effect.gen(function* () {
			const [stat, loadavg, cpu, memory, io] = yield* Effect.forEach(["stat", "loadavg", "pressure/cpu", "pressure/memory", "pressure/io"], (file) => text(`${roots.proc}/${file}`));

			if ([stat, loadavg, cpu, memory, io].some((found) => found === undefined || Option.isNone(found))) return Option.none();
			const value = (found: Option.Option<string> | undefined): string => Option.getOrElse(found ?? Option.none(), () => "");
			const jiffies = ints(value(stat).split("\n")[0] ?? "").slice(0, 8);
			const idle = (jiffies[3] ?? 0) + (jiffies[4] ?? 0);
			const total = jiffies.reduce((sum, each) => sum + each, 0);

			return Option.some({
				busy: total - idle,
				total,
				cpus: (value(stat).match(/^cpu\d+ /gm) ?? []).length,
				load1: Number(value(loadavg).split(" ")[0]),
				pressureUsec: { cpu: someTotal(value(cpu)), memory: someTotal(value(memory)), io: someTotal(value(io)) },
			});
		});

		const read = (at: number): Effect.Effect<Option.Option<Reading>> =>
			Effect.gen(function* () {
				const found = yield* host;

				if (Option.isNone(found)) return Option.none();
				const agent = yield* targets.agent;
				const sandbox = agent === null ? undefined : { cgroups: yield* sandboxCgroups(agent.workspace) };
				const part = (place: Place | undefined) => (place === undefined ? Effect.succeed(null) : counters(place));

				const parts = yield* Effect.all({
					client: part(client),
					display: part(display),
					server: part(server),
					broker: part(agent === null ? undefined : { pids: [agent.pid] }),
					sandbox: part(sandbox),
				});

				return Option.some({ at, host: found.value, parts });
			});

		return { read };
	});

export interface ResourceRecording {
	/** Stops sampling, copies the client's GC log over the run, and answers the summary. */
	readonly stop: Effect.Effect<ResourcesSummary>;
}

/** The server's `tick query` every 5 s on a connection of the recorder's own, opened again after it fails. */
const tickWindows = (latest: Ref.Ref<ResourceSample["tick"]>) =>
	GameConnection.use(({ rcon }) =>
		Effect.provide(
			Effect.forever(
				Effect.gen(function* () {
					const window = parseWindow(yield* Rcon.use((each) => each.command("tick query")));

					if (window !== undefined) yield* Ref.set(latest, { mean_ms: window[0], p99_ms: window[3] });
					yield* Effect.sleep(TICK_WINDOW);
				}),
			),
			rcon,
		),
	).pipe(Effect.ignore, Effect.andThen(Effect.sleep(TICK_WINDOW)), Effect.forever);

/**
 * Writes `resources.jsonl` in `runDir` every second until stopped (docs/LOGS.md, "Resources"): the host, the parts of `targets`, the
 * client's frames from the bridge's `/stats`, which it resets every second, and the server's tick. Nothing it fails to read stops the run.
 */
export const recordResources = (
	runDir: string,
	roots: Roots,
	targets: Targets,
	gcLog: string | undefined,
): Effect.Effect<ResourceRecording, never, Bridge | FileSystem.FileSystem | GameConnection | Scope.Scope> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const bridge = yield* Bridge;
		const reader = yield* sampler(roots, targets);
		const samples: Array<ResourceSample> = [];
		const tick = yield* Ref.make<ResourceSample["tick"]>(null);

		const gcFrom =
			gcLog === undefined
				? 0
				: yield* fs.stat(gcLog).pipe(
						Effect.map((info) => Number(info.size)),
						Effect.orElseSucceed(() => 0),
					);

		const reset = Effect.ignore(bridge.call("/stats/reset", Schema.Unknown, {}));

		const frames = bridge.call("/stats", Stats).pipe(
			Effect.tap(() => reset),
			Effect.map((stats): Frames => ({
				fps: round(stats.mean_fps, 1),
				frame_ms_max: round(stats.frame_time_max_ms, 1),
				loop_fps: tenth(stats.loop_mean_fps),
				loop_ms_p99: tenth(stats.loop_frame_time_p99_ms),
				loop_ms_max: tenth(stats.loop_frame_time_max_ms),
			})),
			Effect.option,
		);

		let before: Reading | undefined;

		const step = Effect.gen(function* () {
			const seen = yield* frames;
			const reading = yield* reader.read(yield* Clock.currentTimeMillis);

			if (Option.isNone(reading)) return;

			if (before !== undefined) {
				const sample = sampleOf(before, reading.value, Option.getOrNull(seen), yield* Ref.getAndSet(tick, null));

				samples.push(sample);
				yield* Effect.ignore(fs.writeFileString(`${runDir}/${RESOURCES}`, `${JSON.stringify(sample)}\n`, { flag: "a" }));
			}

			before = reading.value;
		});

		yield* reset;
		const sampling = yield* Effect.forkScoped(Effect.repeat(step, Schedule.fixed("1 second")));
		const ticking = yield* Effect.forkScoped(tickWindows(tick));

		const copyGcLog = (from: string) =>
			Effect.gen(function* () {
				const bytes = yield* fs.readFile(from);
				const run = bytes.subarray(bytes.length < gcFrom ? 0 : gcFrom);

				yield* fs.writeFile(`${runDir}/${CLIENT_GC_LOG}`, run);

				return new TextDecoder().decode(run);
			}).pipe(Effect.orElseSucceed(() => null));

		return {
			stop: Effect.gen(function* () {
				yield* Fiber.interrupt(sampling);
				yield* Fiber.interrupt(ticking);

				return summarize(samples, gcLog === undefined ? null : yield* copyGcLog(gcLog));
			}),
		};
	});
