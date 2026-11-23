import { describe, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { type ExecutionEnv, FileError } from "@earendil-works/pi-durable/env";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { IMAGE_WINDOW } from "../src/image-window.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { BASH_WAIT_MS, type BashRecord, type EndedBash, openBashCommands, parseBashRecord } from "../src/bash.ts";
import { systemClock } from "../src/bridge/clock.ts";
import { openRunPause, type RunPause } from "../src/run-pause.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { ContainerExecutionEnv } from "../src/container-env.ts";
import { brokerSocketAt, checkPodman, hostPath, imageRef, unshare, workspaceUnder } from "../src/launcher.ts";
import { type MainLoop, openMainLoop, type SandboxEnv } from "../src/main-loop.ts";
import { messageText } from "../src/records.ts";
import type { Runtime } from "../src/runtime.ts";
import { TOOL_NAMES } from "../src/tool-names.ts";
import { hostEnv, readTrace, SIM_SET, type SimRuntime, simRuntime, statePodman, testerSays, untimed } from "./support.ts";
import sandboxImage from "../image.json";

type Call = ReturnType<typeof fauxToolCall>;

const MODEL = { provider: "faux-bash", modelId: "faux" } as const;

const ABOUT = { harness: "programming-agent", objective: "bash", set: SIM_SET, mainModel: "main", timeCapS: 60, tools: { available: TOOL_NAMES, disabled: [] }, imageWindow: IMAGE_WINDOW } as const;

const textOf = (message: Message): string => (message.role === "assistant" ? "" : messageText(message.content));

/** A model that answers the user messages since its last reply with the calls `answer` gives for each, and keeps what it heard and every tool result. */
const scriptedModel = (answer: (heard: string) => Call[]) => {
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }] });
	const heard: string[] = [];
	const results: { text: string; isError: boolean }[] = [];

	const respond = (context: TranscriptContext): AssistantMessage => {
		faux.appendResponses([respond]);
		const fresh = context.messages.slice(context.messages.findLastIndex((m) => m.role === "assistant") + 1);

		for (const message of fresh) if (message.role === "toolResult") results.push({ text: textOf(message), isError: message.isError });
		const said = fresh.flatMap((message) => (message.role === "user" ? [untimed(textOf(message))] : []));

		heard.push(...said);
		const calls = said.flatMap(answer);

		return calls.length > 0 ? fauxAssistantMessage(calls, { stopReason: "toolUse" }) : fauxAssistantMessage(fauxText("ok"));
	};

	faux.setResponses([respond]);
	const models = createModels();

	models.setProvider(faux.provider);

	return { models, heard, results };
};

const until = async (held: () => boolean, ms = 20_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held() && performance.now() < end) await Bun.sleep(10);

	if (!held()) throw new Error("timed out waiting");
};

const open = (t: SimRuntime, model: ReturnType<typeof scriptedModel>, startEnv: () => Promise<SandboxEnv>, bashWaitMs = BASH_WAIT_MS, leftMs = 0): Promise<MainLoop> =>
	openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => leftMs,
		player: null,
		objective: "Make a crafting table.",
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models: model.models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		disabled: [],
		startEnv,
		bashWaitMs,
	});

const records = (t: SimRuntime): BashRecord[] =>
	readdirSync(t.runtime.layout.bash)
		.filter((name) => name.endsWith(".json"))
		.map((name) => parseBashRecord(readFileSync(join(t.runtime.layout.bash, name), "utf8")).unwrap())
		.sort((a, b) => a.id - b.id);

const ended = (model: ReturnType<typeof scriptedModel>, id: number): string[] => model.heard.filter((heard) => heard.startsWith(`bash ${id} ended:`));

describe("bash in the main loop, on a host environment", () => {
	test("a command that ends within the wait answers with its exit code and output, and is recorded and traced under its call", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel((heard) => (heard === "Chat from tester: go" ? [fauxToolCall("bash", { command: "echo hi; echo oops >&2; exit 3" })] : []));
		const loop = await open(t, model, () => hostEnv(t.runtime.layout.workspace), 5_000);

		await loop.deliver(testerSays("go"));
		await until(() => model.results.length === 1);
		await loop.stop();
		const log = join(t.runtime.layout.workspace, ".bash", "1.log");

		expect(model.results).toEqual([{ text: `exit code 3. Output (tail of ${log}):\nhi\noops\n`, isError: true }]);
		expect(readFileSync(log, "utf8")).toBe("hi\noops\n");
		const [record, ...more] = records(t);

		expect(more).toEqual([]);
		expect(record).toMatchObject({
			id: 1,
			command: "echo hi; echo oops >&2; exit 3",
			mode: "waited",
			log,
			timeoutS: null,
			end: { status: { kind: "exited", code: 3 }, tail: "hi\noops\n", event: false },
		});
		const trace = readTrace(t.runtime.layout.trace);
		const call = trace.find((line) => line.kind === "tool-call" && line.name === "bash");

		expect(trace.find((line) => line.kind === "bash")).toMatchObject({ span: record?.span, parent: call?.span, status: "error", attrs: { id: 1, status: "exited", exitCode: 3, event: false } });
		await t.stop();
	}, 60_000);

	test("a bash call waits 15 seconds by default, then answers running and goes on", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel((heard) => (heard === "Chat from tester: go" ? [fauxToolCall("bash", { command: "sleep 30" })] : []));
		const loop = await open(t, model, () => hostEnv(t.runtime.layout.workspace));
		const began = performance.now();

		await loop.deliver(testerSays("go"));
		await until(() => model.results.length === 1, 25_000);
		const waited = performance.now() - began;

		await loop.stop();
		expect(model.results[0]).toMatchObject({ text: expect.stringContaining("running, id 1"), isError: false });
		expect(waited).toBeGreaterThan(14_500);
		expect(waited).toBeLessThan(18_000);
		await t.stop();
	}, 60_000);

	test("a background program that another program preempted ends with exit code 1 and the error in the end message", async () => {
		const t = await simRuntime({ about: ABOUT });
		t.write("watch.ts", 'import { mcsdk } from "mcsdk"; await mcsdk.core.takeControl(); for (;;) { await mcsdk.core.look({ yaw: 1, pitch: 0 }); await Bun.sleep(50); }');
		const model = scriptedModel((heard) => (heard === "Chat from tester: go" ? [fauxToolCall("bash", { command: "bun run watch.ts", async: true })] : []));
		const loop = await open(t, model, () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket), 5_000);

		try {
			await loop.deliver(testerSays("go"));
			await until(() => model.results.length === 1);
			await Bun.sleep(1_500);
			await connect(t.runtime.layout.socket).core.takeControl();
			await until(() => ended(model, 1).length === 1);
			expect(ended(model, 1)[0]).toContain("exit code 1");
			expect(ended(model, 1)[0]).toContain("control was taken by");
		} finally {
			await loop.stop();
			await t.stop();
		}
	}, 60_000);

	test("a killed program's bash end event preserves its pending SDK call", async () => {
		const t = await simRuntime({ about: ABOUT });
		t.write("waiting.ts", 'import { mcsdk } from "mcsdk"; await mcsdk.core.takeControl(); await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 30000 });');

		const model = scriptedModel((heard) =>
			heard === "Chat from tester: go"
				? [fauxToolCall("bash", { command: "bun run waiting.ts", async: true })]
				: heard === "Chat from tester: kill"
					? [fauxToolCall("bash", { command: "pkill -f '^bun run waiting.ts$'" })]
					: [],
		);

		const loop = await open(t, model, () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket), 5_000);

		try {
			await loop.deliver(testerSays("go"));
			await until(() => t.sim.heldKeys.includes("forward"));
			await loop.deliver(testerSays("kill"));
			await until(() => ended(model, 1).length === 1);
			expect(ended(model, 1)[0]).toContain("Last in-flight call: move");
			expect(records(t)[0]?.end?.lastInFlight).toMatchObject({
				kind: "move",
				request: expect.any(String),
				execution: expect.stringMatching(/^x-/),
				start: expect.any(String),
				span: expect.any(String),
			});
			await until(() => !t.sim.heldKeys.includes("forward"));
		} finally {
			await loop.stop();
			await t.stop();
		}
	}, 60_000);

	test("property: a command answers ended or running, and each that answered running has its end arrive once, with its record", async () => {
		const t = await simRuntime({ about: ABOUT });
		let pending: Call[] = [];
		const model = scriptedModel((heard) => (heard.startsWith("Chat from tester:") ? pending : []));
		const loop = await open(t, model, () => hostEnv(t.runtime.layout.workspace), 300);
		let cases = 0;
		let first = 1;

		try {
			await hegel.testAsync(
				async (tc) => {
					const commands = tc.draw(gs.arrays(gs.tuples(gs.integers({ minValue: 0, maxValue: 6 }), gs.booleans()), { minSize: 1, maxSize: 3 }));
					const ids = commands.map((_, i) => first + i);

					first += commands.length;
					pending = commands.map(([tenths, async], i) => fauxToolCall("bash", { command: `sleep 0.${tenths}; echo done ${ids[i]}`, async }));
					const before = model.results.length;

					await loop.deliver(testerSays(`case ${++cases}`));
					await until(() => model.results.length === before + commands.length);
					const answers = model.results.slice(before);
					const running = ids.filter((_, i) => answers[i]?.text.startsWith(`running, id ${ids[i]}.`));

					await until(() => running.every((id) => ended(model, id).length > 0));
					await Bun.sleep(100);

					for (const [i, id] of ids.entries()) {
						const answered = running.includes(id);
						const record = records(t).find((r) => r.id === id);

						expect(answered || answers[i]?.text.startsWith("exit code 0.")).toBe(true);

						if (commands[i]?.[1] === true) expect(answered).toBe(true);
						expect(ended(model, id).length).toBe(answered ? 1 : 0);

						if (answered) expect(ended(model, id)[0]).toContain(`done ${id}`);
						expect(record?.end).toMatchObject({ status: { kind: "exited", code: 0 }, event: answered });
					}
				},
				{ testCases: 12 },
			);
		} finally {
			await loop.stop();
			await t.stop();
		}
	}, 120_000);

	test("exit code 1 with no output answers as no output and is not an error; exit code 1 with output stays one", async () => {
		const t = await simRuntime({ about: ABOUT });

		const model = scriptedModel((heard) =>
			heard === "Chat from tester: go" ? [fauxToolCall("bash", { command: "echo nope | grep yes" }), fauxToolCall("bash", { command: "echo why; exit 1" })] : [],
		);

		const loop = await open(t, model, () => hostEnv(t.runtime.layout.workspace), 5_000);

		await loop.deliver(testerSays("go"));
		await until(() => model.results.length === 2);
		await loop.stop();
		expect(model.results).toEqual([
			{ text: "no output (exit 1).", isError: false },
			{ text: `exit code 1. Output (tail of ${join(t.runtime.layout.workspace, ".bash", "2.log")}):\nwhy\n`, isError: true },
		]);
		expect(records(t).map((record) => record.end?.status)).toEqual([
			{ kind: "exited", code: 1 },
			{ kind: "exited", code: 1 },
		]);
		await t.stop();
	}, 60_000);

	test("a timed-out command that pipes a program into tail keeps what the program wrote, and its answer says it was killed and where the log is", async () => {
		const t = await simRuntime({ about: ABOUT });

		const model = scriptedModel((heard) =>
			heard === "Chat from tester: go" ? [fauxToolCall("bash", { command: "(for i in 1 2 3 4; do echo line$i; done; sleep 30) | tail -2; echo never", timeout: 1 })] : [],
		);

		const loop = await open(t, model, () => hostEnv(t.runtime.layout.workspace), 20_000);

		await loop.deliver(testerSays("go"));
		await until(() => model.results.length === 1, 30_000);
		await loop.stop();
		const log = join(t.runtime.layout.workspace, ".bash", "1.log");

		expect(model.results).toEqual([{ text: `timed out after 1 s and was killed. Output (tail of ${log}, which holds everything it wrote before the kill):\nline3\nline4\n`, isError: true }]);
		expect(records(t)[0]?.end?.status).toEqual({ kind: "timed-out" });
		await t.stop();
	}, 60_000);

	test("a timeout ends a command; stopping the loop aborts a command still in its wait and ends one that answered running", async () => {
		const t = await simRuntime({ about: ABOUT });

		const model = scriptedModel((heard) =>
			heard === "Chat from tester: timeout"
				? [fauxToolCall("bash", { command: "sleep 30", timeout: 0.3, async: true })]
				: heard === "Chat from tester: long"
					? [fauxToolCall("bash", { command: "sleep 30", async: true }), fauxToolCall("bash", { command: "sleep 30" })]
					: [],
		);

		const loop = await open(t, model, () => hostEnv(t.runtime.layout.workspace), 20_000);

		await loop.deliver(testerSays("timeout"));
		await until(() => ended(model, 1).length === 1);
		expect(ended(model, 1)[0]).toMatch(/^bash 1 ended: ran \d+\.\d s, timed out after 0\.3 s and was killed\./);
		await loop.deliver(testerSays("long"));
		await until(() => records(t).length === 3);
		await Bun.sleep(200);
		await loop.stop();

		expect(records(t).map((record) => [record.id, record.end?.status.kind, record.end?.event])).toEqual([
			[1, "timed-out", true],
			[2, "run-ended", false],
			[3, "aborted", false],
		]);
		expect(model.heard.filter((heard) => heard.startsWith("bash"))).toHaveLength(1);
		await t.stop();
	}, 60_000);
});

describe("bash commands, their answer and their end event", () => {
	const commandsIn = (dir: string, waitMs: number, ended: (record: EndedBash) => Promise<boolean>, pause: RunPause = openRunPause(systemClock)) => {
		const traced: Parameters<Runtime["trace"]>[0][] = [];
		const commands = openBashCommands({ records: join(dir, "records"), waitMs, trace: async (line) => void traced.push(line), pause, ended });

		return { commands, traced, record: (id: number): BashRecord => parseBashRecord(readFileSync(join(dir, "records", `${id}.json`), "utf8")).unwrap() };
	};

	test("a command that ends before the wait still answers by the wait when reading its log stalls, and its end then arrives once", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "bash-wait-")));
		const reader = Promise.withResolvers<Awaited<ReturnType<ExecutionEnv["openBinaryReader"]>>>();
		const env = Object.assign(await hostEnv(dir), { openBinaryReader: () => reader.promise });
		const heard: EndedBash[] = [];
		const { commands, record } = commandsIn(dir, 50, async (ended) => heard.push(ended) > 0);
		const answer = commands.run({ command: "true" }, "call", env, undefined);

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
});

const IMAGE = process.env.LAMO_SANDBOX_BUN_IMAGE ?? `${sandboxImage.name}:${sandboxImage.tag}`;

const podman = await checkPodman(process.env);

const available = podman.isOk() && (await statePodman(["image", "exists", IMAGE])).code === 0;

if (!available) console.warn(`SKIPPED bash container tests: ${podman.isErr() ? podman.error.message : "build and load the runtime image"}`);

/**
 * A run against the simulator whose main loop's environments are real containers on its workspace. The containers' broker socket is a server that only counts
 * the connections open on it, so a test sees a process that still holds one. `envs` are the containers the loop started, newest last; the test cleans them up
 * after the loop stops, so it can still look inside one.
 */
const withContainer = async (
	use: (
		t: SimRuntime,
		envs: ContainerExecutionEnv[],
		broker: { open: Set<Socket>; accepted: number },
		start: (model: ReturnType<typeof scriptedModel>, bashWaitMs: number, leftMs?: number) => Promise<MainLoop>,
	) => Promise<void>,
): Promise<void> => {
	const t = await simRuntime({ about: ABOUT });
	const socket = join(t.root, "counted.sock");
	const broker = { open: new Set<Socket>(), accepted: 0 };

	const server = createServer((connection) => {
		broker.accepted += 1;
		broker.open.add(connection);
		connection.on("close", () => broker.open.delete(connection));
	});

	await new Promise<void>((resolve) => server.listen(socket, resolve));
	chmodSync(socket, 0o777);
	const { layout } = t.runtime;

	const spec = {
		workspace: workspaceUnder(t.root, layout.workspace).unwrap(),
		sdk: hostPath(layout.sdk).unwrap(),
		libraries: hostPath(layout.libraries).unwrap(),
		brokerSocket: brokerSocketAt(socket).unwrap(),
		image: imageRef(IMAGE).unwrap(),
	};

	const envs: ContainerExecutionEnv[] = [];
	const loops: MainLoop[] = [];

	const startEnv = async (): Promise<SandboxEnv> => {
		const env = await ContainerExecutionEnv.start(spec);

		envs.push(env);

		return Object.assign(env, { cleanup: async () => undefined });
	};

	const start = async (model: ReturnType<typeof scriptedModel>, bashWaitMs: number, leftMs?: number): Promise<MainLoop> => {
		const loop = await open(t, model, startEnv, bashWaitMs, leftMs);

		loops.push(loop);

		return loop;
	};

	try {
		await use(t, envs, broker, start);
	} finally {
		await Promise.all(loops.map((loop) => loop.stop()));
		await Promise.all(envs.map((env) => ContainerExecutionEnv.prototype.cleanup.call(env, BACKGROUND_CONTEXT)));
		server.close();
		await t.runtime.stop();
		(await unshare(["rm", "-rf", layout.workspace])).unwrap();
		t.remove();
	}
};

/** The newest environment the loop started. */
const newest = (envs: ContainerExecutionEnv[]): ContainerExecutionEnv => {
	const env = envs.at(-1);

	if (env === undefined) throw new Error("no environment started");

	return env;
};

const output = async (env: ExecutionEnv, command: string): Promise<string> => {
	let text = "";

	await env.exec(command, { onOutput: (chunk) => void (text += chunk) }, BACKGROUND_CONTEXT);

	return text;
};

describe.skipIf(!available)("bash in the main loop, in a sandbox container", () => {
	test("past the wait a command answers running and its end arrives once; async answers at once; a kill from bash ends a command by its signal", async () =>
		withContainer(async (t, envs, _broker, start) => {
			const model = scriptedModel((heard) => {
				if (heard === "Chat from tester: go")
					return [
						fauxToolCall("bash", { command: "sleep 0.2; echo quick" }),
						fauxToolCall("bash", { command: "sleep 2; echo slow" }),
						fauxToolCall("bash", { command: "echo $MCSDK_PARENT; exec sleep 300", async: true }),
					];

				if (heard === "Chat from tester: kill") return [fauxToolCall("bash", { command: "pkill -x sleep" })];

				return [];
			});

			const loop = await start(model, 1_000);
			const started = performance.now();

			await loop.deliver(testerSays("go"));
			await until(() => model.results.length === 3);

			expect(performance.now() - started).toBeLessThan(10_000);
			expect(model.results).toEqual([
				{ text: "exit code 0. Output (tail of /work/.bash/1.log):\nquick\n", isError: false },
				{ text: "running, id 2. Output so far is in /work/.bash/2.log. Its end arrives as a message that wakes you, so end your turn rather than polling it with sleep.", isError: false },
				{ text: "running, id 3. Output so far is in /work/.bash/3.log. Its end arrives as a message that wakes you, so end your turn rather than polling it with sleep.", isError: false },
			]);
			await until(() => ended(model, 2).length === 1);
			expect(ended(model, 2)).toEqual([expect.stringMatching(/^bash 2 ended: ran 2\.\d s, exit code 0\. Output \(tail of \/work\/\.bash\/2\.log\):\nslow\n$/)]);
			expect(await output(newest(envs), "cat /work/.bash/3.log")).toBe(`${records(t)[2]?.span}\n`);
			await loop.deliver(testerSays("kill"));
			await until(() => ended(model, 3).length === 1);
			await Bun.sleep(300);
			await loop.stop();

			expect(ended(model, 3)[0]).toMatch(/^bash 3 ended: ran \d+\.\d s, exit code 143 \(signal 15\)\./);
			expect(model.heard.filter((heard) => heard.startsWith("bash"))).toHaveLength(2);
			expect(records(t).map((record) => [record.id, record.end?.event])).toEqual([
				[1, false],
				[2, true],
				[3, true],
				[4, false],
			]);
		}));

	test("what a command leaves running with & or detached goes on after its end and is listed in its answer; the run is not at a stop until it is killed", async () =>
		withContainer(async (_t, envs, broker, start) => {
			const detach = `bun -e 'require("node:child_process").spawn("sleep", ["301"], { detached: true, stdio: "ignore" }).unref()'`;
			const connect = `bun -e 'require("node:net").createConnection("/run/broker.sock", () => Bun.write("connected", "")); setInterval(() => {}, 1000)'`;

			const model = scriptedModel((heard) =>
				heard === "Chat from tester: leave"
					? [fauxToolCall("bash", { command: `${connect} & ${detach}; while [ ! -e connected ]; do sleep 0.1; done; echo left` })]
					: heard === "Chat from tester: kill"
						? [fauxToolCall("bash", { command: "pkill -f createConnection; pkill -x sleep" })]
						: [],
			);

			const loop = await start(model, 20_000, 600_000);

			await loop.deliver(testerSays("leave"));
			await until(() => model.results.length === 1);

			expect(model.results[0]?.text).toMatch(
				/^exit code 0\. 2 processes it started are still running \(PID \d+, \d+\): they go on until killed with `kill PID` or until the run ends\. Output \(tail of \/work\/\.bash\/1\.log\):\nleft\n/,
			);
			expect(broker.open.size).toBe(1);
			expect(await output(newest(envs), "pgrep -c -x sleep || true")).toBe("1\n");
			await Bun.sleep(1_500);
			expect(model.heard.filter((heard) => heard.includes("The run is still going"))).toEqual([]);
			await loop.deliver(testerSays("kill"));
			await until(() => model.heard.some((heard) => heard.includes("The run is still going")));
			await until(() => broker.open.size === 0, 5_000);
			expect(await output(newest(envs), "pgrep -c -x sleep || true")).toBe("0\n");
			await loop.stop();
		}));

	test("the end of a command that answered running lists what it left, and stopping the loop kills it", async () =>
		withContainer(async (t, envs, _broker, start) => {
			const model = scriptedModel((heard) => (heard === "Chat from tester: leave" ? [fauxToolCall("bash", { command: "nohup sleep 302 > /dev/null 2>&1 & echo started", async: true })] : []));
			const loop = await start(model, 5_000);

			await loop.deliver(testerSays("leave"));
			await until(() => ended(model, 1).length === 1);
			expect(ended(model, 1)).toEqual([expect.stringMatching(/^bash 1 ended: ran \d+\.\d s, exit code 0\. 1 process it started is still running \(PID \d+\)/)]);
			expect(await output(newest(envs), "pgrep -c -x sleep || true")).toBe("1\n");
			await loop.stop();

			expect(await output(newest(envs), "pgrep -c -x sleep || true")).toBe("0\n");
			expect(records(t)[0]?.end?.status).toEqual({ kind: "exited", code: 0 });
		}));

	test("stopping the loop kills a waiting command's process tree", async () =>
		withContainer(async (t, envs, _broker, start) => {
			const detach = `bun -e 'require("node:child_process").spawn("sleep", ["302"], { detached: true, stdio: "ignore" }).unref()'`;
			const model = scriptedModel((heard) => (heard === "Chat from tester: wait" ? [fauxToolCall("bash", { command: `${detach}; sleep 303` })] : []));
			const loop = await start(model, 20_000);

			await loop.deliver(testerSays("wait"));

			for (let tries = 0; tries < 100 && (await output(newest(envs), "pgrep -c -x sleep || true")) !== "2\n"; tries++) await Bun.sleep(50);

			await loop.stop();

			expect(await output(newest(envs), "pgrep -c -x sleep || true")).toBe("0\n");
			expect(records(t)[0]?.end?.status).toEqual({ kind: "aborted" });
		}));

	test("a pkill -f of text in the command kills the process it names and not the shell running the command", async () =>
		withContainer(async (t, _envs, _broker, start) => {
			const model = scriptedModel((heard) =>
				heard === "Chat from tester: go" ? [fauxToolCall("bash", { command: "sleep 311 & sleep 0.2; pkill -f 'sleep 311'; sleep 0.2; pgrep -f 'sleep 311' || echo gone" })] : [],
			);

			const loop = await start(model, 5_000);

			await loop.deliver(testerSays("go"));
			await until(() => model.results.length === 1);
			await loop.stop();

			expect(model.results).toEqual([{ text: "exit code 0. Output (tail of /work/.bash/1.log):\ngone\n", isError: false }]);
			expect(records(t)[0]?.end?.status).toEqual({ kind: "exited", code: 0 });
		}));

	test("a crash of the environment mid-command ends the command once, as failed; the next call starts a fresh container, the conversation is told once, and /work is kept", async () =>
		withContainer(async (t, envs, _broker, start) => {
			const model = scriptedModel((heard) => {
				if (heard === "Chat from tester: go")
					return [fauxToolCall("bash", { command: "echo kept > kept; cat /proc/sys/kernel/hostname" }), fauxToolCall("bash", { command: "sleep 300", async: true })];

				if (heard === "Chat from tester: again") return [fauxToolCall("bash", { command: "cat kept; cat /proc/sys/kernel/hostname" }), fauxToolCall("bash", { command: "echo second" })];

				return [];
			});

			const loop = await start(model, 5_000);

			await loop.deliver(testerSays("go"));
			await until(() => model.results.length === 2);
			const name = model.results[0]?.text.split("\n")[1] ?? "";

			expect((await statePodman(["kill", "--signal", "KILL", name])).code).toBe(0);
			await until(() => ended(model, 2).length === 1);
			await loop.deliver(testerSays("again"));
			await until(() => model.results.length === 4);
			await Bun.sleep(300);
			await loop.stop();

			expect(ended(model, 2)).toEqual([expect.stringMatching(/^bash 2 ended: ran \d+\.\d s, failed: Environment container ended/)]);
			expect(records(t)[1]?.end).toMatchObject({ status: { kind: "failed" }, event: true });
			expect(envs).toHaveLength(2);
			expect(model.results[2]?.text).toMatch(/^exit code 0\. Output \(tail of \/work\/\.bash\/3\.log\):\nkept\n[0-9a-f]+\n$/);
			expect(model.results[2]?.text).not.toContain(name);
			expect(model.results[3]?.text).toBe("exit code 0. Output (tail of /work/.bash/4.log):\nsecond\n");
			expect(model.heard.filter((heard) => heard.startsWith("The sandbox environment had ended"))).toHaveLength(1);
		}));
});
