import { describe, expect, test } from "bun:test";
import { type ExecutionEnv, FileError } from "@earendil-works/pi-durable/env";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BashRecord, type EndedBash, openBashCommands, parseBashRecord } from "../src/bash.ts";
import { systemClock } from "../src/bridge/clock.ts";
import { openRunPause, type RunPause } from "../src/run-pause.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import type { Runtime } from "../src/runtime.ts";
import { hostEnv } from "./support.ts";

describe("bash commands, their answer and their end event", () => {
	const commandsIn = (dir: string, waitMs: number, ended: (record: EndedBash) => Promise<boolean>, pause: RunPause = openRunPause(systemClock)) => {
		const traced: Parameters<Runtime["trace"]>[0][] = [];
		const commands = openBashCommands({ records: join(dir, "records"), waitMs, trace: async (line) => void traced.push(line), pause, ended });

		return { commands, traced, record: (id: number): BashRecord => parseBashRecord(readFileSync(join(dir, "records", `${id}.json`), "utf8")).unwrap() };
	};

	test("a command that ends before the wait still answers by the wait when reading its log stalls, and its end then arrives once", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "bash-wait-")));
		const reading = Promise.withResolvers<void>();
		const reader = Promise.withResolvers<Awaited<ReturnType<ExecutionEnv["openBinaryReader"]>>>();

		const env = Object.assign(await hostEnv(dir), {
			openBinaryReader: () => {
				reading.resolve();

				return reader.promise;
			},
		});

		const heard: EndedBash[] = [];
		const { commands, record } = commandsIn(dir, 50, async (ended) => heard.push(ended) > 0);
		const answer = commands.run({ command: "true" }, "call", env, undefined);

		await reading.promise;
		expect(await Promise.race([answer, Bun.sleep(2_000).then(() => "no answer")])).toMatchObject({ kind: "running", record: { id: 1 } });
		reader.resolve({ ok: false, error: new FileError("unknown", "gated") });
		await commands.stop();

		expect(heard.map((ended) => ended.id)).toEqual([1]);
		expect(record(1).end).toMatchObject({ status: { kind: "exited", code: 0 }, event: true });
		rmSync(dir, { recursive: true, force: true });
	});

	test("a record says its end went in as an event only once the event was submitted", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "bash-event-")));
		const submitted = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()];
		const { commands, traced, record } = commandsIn(dir, 60_000, (ended) => submitted[ended.id - 1]?.promise ?? Promise.resolve(false));
		const env = await hostEnv(dir);

		await commands.run({ command: "true", async: true }, "call", env, undefined);
		await commands.run({ command: "true", async: true }, "call", env, undefined);

		for (let tries = 0; tries < 200 && (record(1).end === null || record(2).end === null); tries++) await Bun.sleep(10);

		expect([record(1).end?.event, record(2).end?.event]).toEqual([false, false]);
		submitted[0]?.resolve(false);
		submitted[1]?.resolve(true);
		await commands.stop();

		expect([record(1).end?.event, record(2).end?.event]).toEqual([false, true]);
		expect(traced.map(({ attrs }) => [attrs.id, attrs.event])).toEqual([
			[1, false],
			[2, true],
		]);
		rmSync(dir, { recursive: true, force: true });
	});

	test("a timeout counts only time outside the run's pauses: 120 s with a 100 s pause in the middle has not passed at 120 s, and passes at 220 s", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "bash-pause-")));
		const clock = new VirtualClock();
		const pause = openRunPause(clock);
		const heard: EndedBash[] = [];
		const { commands, record } = commandsIn(dir, 0, async (ended) => heard.push(ended) > 0, pause);

		await commands.run({ command: "sleep 600", timeout: 120, async: true }, "call", await hostEnv(dir), undefined);
		await clock.advance(20_000);
		pause.pause();
		await clock.advance(100_000);
		pause.resume();
		await Bun.sleep(200);
		expect(record(1).end).toBeNull();
		await clock.advance(99_000);
		await Bun.sleep(200);
		expect(record(1).end).toBeNull();
		await clock.advance(1_000);

		for (let tries = 0; tries < 200 && heard.length === 0; tries++) await Bun.sleep(10);

		expect(heard.map((ended) => ended.end.status)).toEqual([{ kind: "timed-out" }]);
		await commands.stop();
		rmSync(dir, { recursive: true, force: true });
	});

	test("a long output keeps its start and its end, with how much was cut between them", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "bash-long-")));
		const { commands } = commandsIn(dir, 60_000, async () => false);
		const answer = await commands.run({ command: "echo first error; seq 1 20000; echo last line" }, "call", await hostEnv(dir), undefined);

		if (answer.kind !== "ended") throw new Error("the command did not end within the wait");
		const shown = answer.record.end.tail;
		const size = readFileSync(answer.record.log).length;
		const cut = Number(/\[\.\.\. (\d+) bytes cut/.exec(shown)?.[1]);

		expect(shown).toStartWith("first error\n1\n");
		expect(shown).toEndWith("20000\nlast line\n");
		expect(new TextEncoder().encode(shown.replace(/\[\.\.\. .*\]\n/, "")).length + cut).toBe(size);
		await commands.stop();
		rmSync(dir, { recursive: true, force: true });
	});
});
