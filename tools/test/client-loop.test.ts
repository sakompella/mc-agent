import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { Sets } from "../src/site.ts";
import { buildLaunch } from "../src/make-launch-cmd.ts";
import { appendRotating, type Client, Exit, keepClientRunning, preparedRun, runGuard, treeRssMb } from "../src/client-loop.ts";

/** A client that ends as `exits` say, one run after the other, and records what the loop did around them. */
const fakeClient = (exits: ReadonlyArray<Exit>, serverUp: ReadonlyArray<boolean> = []) => {
	const log: Array<string> = [];
	const breaches: Array<number> = [];
	const pauses: Array<number> = [];
	const polls = [...serverUp];
	let runs = 0;

	const client: Client = {
		serverUp: Effect.sync(() => polls.shift() ?? true),
		run: Effect.sync(() => exits[runs++] ?? Exit.Exited({ code: 0 })),
		log: (line) => Effect.sync(() => void log.push(line)),
		recordBreach: (code) => Effect.sync(() => void breaches.push(code)),
		pause: (duration) => Effect.sync(() => void pauses.push(Duration.toSeconds(duration))),
	};

	return { client, log, breaches, pauses, runs: () => runs };
};

test("a signal stops the loop after one run, a crash is run again after ten seconds, and a clean exit ends it", async () => {
	for (const [exits, code, runs] of [
		[[Exit.Signalled({ signal: 9 })], 137, 1],
		[[Exit.Signalled({ signal: 15 })], 143, 1],
		[[Exit.Exited({ code: 1 }), Exit.Exited({ code: 0 })], 0, 2],
	] as const) {
		const fake = fakeClient(exits);

		expect(await Effect.runPromise(keepClientRunning(fake.client))).toBe(code);
		expect(fake.runs()).toBe(runs);
		expect(fake.pauses).toEqual(runs === 2 ? [10] : []);
	}
});

test("a guard breach is recorded and never relaunched", async () => {
	for (const code of [30, 31, 32, 33, 34]) {
		const fake = fakeClient([Exit.Exited({ code }), Exit.Exited({ code: 0 })]);

		expect(await Effect.runPromise(keepClientRunning(fake.client))).toBe(code);
		expect([fake.breaches, fake.runs()]).toEqual([[code], 1]);
	}
});

test("the loop waits for the server before each run", async () => {
	const fake = fakeClient([Exit.Exited({ code: 0 })], [false, false, true]);

	await Effect.runPromise(keepClientRunning(fake.client));
	expect(fake.pauses).toEqual([5, 5]);
});

test("however the client crashes, it is run at most four times, and the loop gives up with 1", () => {
	hegel.test((tc) => {
		const crashes = tc.draw(
			gs.arrays(
				gs.integers({ minValue: 1, maxValue: 255 }).filter((code) => code < 30 || code > 34),
				{ maxSize: 8 },
			),
		);

		const ending = tc.draw(gs.sampledFrom([Exit.Exited({ code: 0 }), Exit.Exited({ code: 31 }), Exit.Signalled({ signal: 9 })]));
		const fake = fakeClient([...crashes.map((code) => Exit.Exited({ code })), ending]);
		const result = Effect.runSync(keepClientRunning(fake.client));

		if (crashes.length <= 3) {
			expect(fake.runs()).toBe(crashes.length + 1);
			expect(result).toBe(Exit.$match(ending, { Exited: ({ code }) => code, Signalled: ({ signal }) => 128 + signal }));
		} else {
			expect(fake.runs()).toBe(4);
			expect(result).toBe(1);
		}
	});
});

test("a client that ran five minutes before it crashed is relaunched however many crashes came before", async () => {
	const fake = fakeClient([1, 1, 1, 1, 1, 1].map((code) => Exit.Exited({ code })));
	const steady = { ...fake.client, run: Effect.andThen(TestClock.adjust("5 minutes"), fake.client.run) };

	expect(await Effect.runPromise(keepClientRunning(steady).pipe(Effect.provide(TestClock.layer())))).toBe(0);
	expect(fake.runs()).toBe(7);
});

test("the log is rotated past ten megabytes, keeping the newest three older files", () => {
	const path = join(mkdtempSync(join(tmpdir(), "rotate-")), "client.log");

	for (const byte of [1, 2, 3, 4, 5]) appendRotating(path, Buffer.alloc(10_000_001, byte));

	expect(existsSync(path)).toBe(false);
	expect([1, 2, 3].map((at) => readFileSync(`${path}.${at}`)[0])).toEqual([5, 4, 3]);
	expect(existsSync(`${path}.4`)).toBe(false);

	appendRotating(path, "small");
	appendRotating(path, " more");
	expect(readFileSync(path, "utf8")).toBe("small more");
});

test("the memory of a process tree adds the process and everything below it", () => {
	const rows = "  1     0   1000\n 10     1   2048\n 11    10   4096\n 12    11   1024\n 20     1   9999\n";

	expect(treeRssMb(rows, 10)).toBe((2048 + 4096 + 1024) / 1024);
	expect(treeRssMb(rows, 99)).toBe(0);
});

const scratch = (): string => mkdtempSync(join(tmpdir(), "guard-"));

test("a guard's output goes to the log, and its exit code or its killing signal is how the client ended", async () => {
	const dir = scratch();
	const log = join(dir, "client.log");

	expect(await Effect.runPromise(runGuard(["sh", "-c", "echo out; echo err >&2; exit 7"], dir, log, join(dir, "rss.log")))).toEqual(Exit.Exited({ code: 7 }));
	expect(readFileSync(log, "utf8").split("\n").toSorted().join("|")).toBe("|err|out");
	expect(await Effect.runPromise(runGuard(["sh", "-c", "kill -9 $$"], dir, log, join(dir, "rss.log")))).toEqual(Exit.Signalled({ signal: 9 }));
});

test("stopping the loop sends the guard SIGTERM and waits for it to finish", async () => {
	const dir = scratch();
	const marker = join(dir, "terminated");
	const guard = `trap 'echo term > ${marker}; exit 0' TERM; echo ready; while true; do sleep 0.05; done`;
	const log = join(dir, "client.log");
	const fiber = Effect.runFork(runGuard(["sh", "-c", guard], dir, log, join(dir, "rss.log")));

	while (!existsSync(log) || readFileSync(log, "utf8") === "") await Bun.sleep(20);

	await Effect.runPromise(Fiber.interrupt(fiber));
	expect(readFileSync(marker, "utf8")).toBe("term\n");
	writeFileSync(marker, "");
});

test("a client whose preparation fails is a crash: logged, run again after ten seconds, and given up on after four", async () => {
	const lines: Array<string> = [];
	const pauses: Array<number> = [];
	let tries = 0;

	const client: Client = {
		serverUp: Effect.succeed(true),
		run: preparedRun(
			Effect.suspend(() => (tries++ < 10 ? Effect.fail({ message: "the bridge jar is stale" }) : Effect.succeed("plan"))),
			() => Effect.succeed(Exit.Exited({ code: 0 })),
			(line) => Effect.sync(() => void lines.push(line)),
		),
		log: (line) => Effect.sync(() => void lines.push(line)),
		recordBreach: () => Effect.void,
		pause: (duration) => Effect.sync(() => void pauses.push(Duration.toSeconds(duration))),
	};

	expect(await Effect.runPromise(keepClientRunning(client))).toBe(1);
	expect([tries, pauses]).toEqual([4, [10, 10, 10]]);
	expect(lines).toContain("[loop] the bridge jar is stale");
});

test("a launcher file that is missing is a failed preparation, not a crash of the loop", async () => {
	const lines: Array<string> = [];
	const root = join(tmpdir(), "no-such-checkout");

	const exit = await Effect.runPromise(
		preparedRun(
			buildLaunch(root, "work", { server: "host:1", username: "lamo" }).pipe(Effect.provide(Sets.layer(root, {})), Effect.provide(BunServices.layer)),
			() => Effect.succeed(Exit.Exited({ code: 0 })),
			(line) => Effect.sync(() => void lines.push(line)),
		),
	);

	expect(exit).toEqual(Exit.Exited({ code: 1 }));
	expect(lines).toHaveLength(1);
});
