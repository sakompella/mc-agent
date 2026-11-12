import { expect, test } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Option } from "effect";
import { type Reading, sampleOf, sampler } from "../src/resources.ts";
import { temporary } from "./fixtures.ts";

interface Counts {
	readonly ticks: number;
	readonly usage: number;
	readonly stall: number;
}

const put = (root: string, path: string, text: string): void => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
};

const stat = (pid: number, name: string, session: number, ticks: number): string => `${pid} (${name}) S 1 ${session} ${session} 0 -1 4194560 0 0 0 0 ${ticks} ${ticks} 0 0 20 0 1 0 100 0 0`;

const pressure = (total: number): string => `some avg10=0.00 avg60=0.00 avg300=0.00 total=${total}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`;

const cgroup = (root: string, path: string, procs: ReadonlyArray<number>, counts: Counts, memory: number): void => {
	put(root, `cgroup${path}/cgroup.procs`, procs.map((pid) => `${pid}\n`).join(""));
	put(root, `cgroup${path}/cpu.stat`, `usage_usec ${counts.usage}\nuser_usec 0\nsystem_usec 0\n`);
	put(root, `cgroup${path}/memory.current`, `${memory}\n`);

	for (const kind of ["cpu", "memory", "io"]) put(root, `cgroup${path}/${kind}.pressure`, pressure(counts.stall));
};

const running = (root: string, pid: number, name: string, session: number, ticks: number, cgroupPath: string): void => {
	put(root, `proc/${pid}/stat`, stat(pid, name, session, ticks));
	put(root, `proc/${pid}/status`, `Name:\t${name}\nVmRSS:\t    2048 kB\n`);
	put(root, `proc/${pid}/cgroup`, `0::${cgroupPath}\n`);
};

const workspaceOf = (root: string): string => join(realpathSync(root), "runs", "agent-run", "workspace");

/** A host with the client's session (cage 10, Xwayland 11, java 12) and its D-Bus daemon (14, a session of its own) in a scope of their own, Paper (20) in its own, the agent's runtime (30) in a service it shares, its container and another run's. */
const host = (root: string, counts: Counts): void => {
	put(root, "proc/stat", `cpu  ${counts.ticks} 0 ${counts.ticks} ${counts.ticks} ${counts.ticks} 0 0 0 0 0\ncpu0 1 0 1 1 0 0 0 0 0 0\ncpu1 1 0 1 1 0 0 0 0 0 0\n`);
	put(root, "proc/loadavg", "3.50 2.00 1.00 2/300 999\n");

	for (const kind of ["cpu", "memory", "io"]) put(root, `proc/pressure/${kind}`, pressure(counts.stall));
	put(root, "client.pid", "10\n");
	put(root, "server.pid", "20\n");

	for (const [pid, name] of [
		[10, ".cage-wrapped"],
		[11, "Xwayland"],
		[12, "java"],
	] as const)
		running(root, pid, name, 10, counts.ticks, "/app.slice/client.scope");
	running(root, 13, "bash", 99, counts.ticks, "/app.slice/client.scope.other");
	running(root, 14, "dbus-daemon", 14, counts.ticks, "/app.slice/client.scope");
	put(root, "proc/14/environ", `HOME=/home/u\0XDG_RUNTIME_DIR=${root}\0`);
	cgroup(root, "/app.slice/client.scope", [10, 11, 12, 14], counts, 3 * 2 ** 30);
	running(root, 20, "java", 20, counts.ticks, "/app.slice/server.scope");
	cgroup(root, "/app.slice/server.scope", [20], counts, 2 ** 30);
	running(root, 30, "bun", 5, counts.ticks, "/app.slice/liveeval.service");
	cgroup(root, "/app.slice/liveeval.service", [30, 31], counts, 2 ** 30);

	mkdirSync(workspaceOf(root), { recursive: true });

	for (const [id, workspace] of [
		["abc", workspaceOf(root)],
		["def", "/runs/other/workspace"],
	] as const) {
		put(root, `crun/${id}/config.json`, JSON.stringify({ mounts: [{ destination: "/work", type: "bind", source: workspace }] }));
		put(root, `crun/${id}/status`, JSON.stringify({ pid: 1, "cgroup-path": `/user.slice/libpod-${id}.scope/container` }));
		cgroup(root, `/user.slice/libpod-${id}.scope`, [40], { ...counts, usage: id === "abc" ? counts.usage : counts.usage * 100 }, 2 ** 28);
	}
};

const readingsOf = async (root: string, steps: ReadonlyArray<readonly [at: number, counts: Counts]>): Promise<ReadonlyArray<Reading>> =>
	Effect.runPromise(
		Effect.gen(function* () {
			host(root, steps[0]?.[1] ?? { ticks: 0, usage: 0, stall: 0 });

			const reader = yield* sampler(
				{ proc: join(root, "proc"), cgroup: join(root, "cgroup"), crun: join(root, "crun") },
				{ clientPidFile: join(root, "client.pid"), serverPidFile: join(root, "server.pid"), agent: Effect.succeed({ pid: 30, workspace: workspaceOf(root) }) },
			);

			const readings: Array<Reading> = [];

			for (const [at, counts] of steps) {
				host(root, counts);
				readings.push(...Option.toArray(yield* reader.read(at)));
			}

			return readings;
		}).pipe(Effect.provide(BunServices.layer)),
	);

test("a part with a cgroup of its own is read from it, one that shares its cgroup from /proc, and the sandbox from the run's own containers", async () => {
	const [root, remove] = temporary();

	try {
		const [before, after] = await readingsOf(root, [
			[1_000, { ticks: 100, usage: 1_000_000, stall: 0 }],
			[3_000, { ticks: 200, usage: 3_000_000, stall: 400_000 }],
		]);

		if (before === undefined || after === undefined) throw new Error("no readings");
		const sample = sampleOf(before, after, null, null);

		expect(sample.at).toBe(3_000);
		expect(sample.host).toEqual({ cpus: 2, load1: 3.5, busy: 0.5, pressure: { cpu: 200, memory: 200, io: 200 } });
		expect(sample.parts.client).toEqual({ cpu: 1, memory_mb: 3072, pressure: { cpu: 200, memory: 200, io: 200 } });
		expect(sample.parts.display).toEqual({ cpu: 2, memory_mb: 4, pressure: null });
		expect(sample.parts.server).toEqual({ cpu: 1, memory_mb: 1024, pressure: { cpu: 200, memory: 200, io: 200 } });
		expect(sample.parts.broker).toEqual({ cpu: 1, memory_mb: 2, pressure: null });
		expect(sample.parts.sandbox).toEqual({ cpu: 1, memory_mb: 256, pressure: { cpu: 200, memory: 200, io: 200 } });
	} finally {
		remove();
	}
});

test("a part that is gone, or not there yet, is null, and a host without /proc gives no reading", async () => {
	const [root, remove] = temporary();

	try {
		const readings = await Effect.runPromise(
			Effect.gen(function* () {
				host(root, { ticks: 1, usage: 1, stall: 1 });
				put(root, "server.pid", "77\n");

				const reader = yield* sampler(
					{ proc: join(root, "proc"), cgroup: join(root, "cgroup"), crun: join(root, "crun") },
					{ clientPidFile: join(root, "absent.pid"), serverPidFile: join(root, "server.pid"), agent: Effect.succeed(null) },
				);

				const missing = yield* sampler(
					{ proc: join(root, "none"), cgroup: join(root, "none"), crun: join(root, "none") },
					{ clientPidFile: undefined, serverPidFile: undefined, agent: Effect.succeed(null) },
				);

				return [yield* reader.read(0), yield* reader.read(1_000), yield* missing.read(0)] as const;
			}).pipe(Effect.provide(BunServices.layer)),
		);

		const [first, second, none] = readings;

		if (Option.isNone(first) || Option.isNone(second)) throw new Error("no readings");
		expect(sampleOf(first.value, second.value, null, null).parts).toEqual({ client: null, display: null, server: null, broker: null, sandbox: null });
		expect(Option.isNone(none)).toBe(true);
	} finally {
		remove();
	}
});

test("a detached checkout's logs link matches the canonical workspace source Podman mounts", async () => {
	const [root, remove] = temporary();

	try {
		const readings = await Effect.runPromise(
			Effect.gen(function* () {
				host(root, { ticks: 100, usage: 1_000_000, stall: 0 });
				const checkout = join(root, "detached");

				mkdirSync(checkout);
				symlinkSync(join(root, "runs"), join(checkout, "logs"));

				const reader = yield* sampler(
					{ proc: join(root, "proc"), cgroup: join(root, "cgroup"), crun: join(root, "crun") },
					{ clientPidFile: undefined, serverPidFile: undefined, agent: Effect.succeed({ pid: 30, workspace: join(checkout, "logs", "agent-run", "workspace") }) },
				);

				const before = yield* reader.read(1_000);

				host(root, { ticks: 200, usage: 3_000_000, stall: 400_000 });

				return [before, yield* reader.read(3_000)] as const;
			}).pipe(Effect.provide(BunServices.layer)),
		);

		const [before, after] = readings;

		if (Option.isNone(before) || Option.isNone(after)) throw new Error("no readings");
		expect(sampleOf(before.value, after.value, null, null).parts.sandbox).toEqual({ cpu: 1, memory_mb: 256, pressure: { cpu: 200, memory: 200, io: 200 } });
	} finally {
		remove();
	}
});
