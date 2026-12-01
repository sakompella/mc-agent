import { describe, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { chmodSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { ContainerExecutionEnv } from "../src/container-env.ts";
import { brokerSocketAt, hostPath, imageRef, unshare, workspaceUnder } from "../src/launcher.ts";
import { type MainLoop, type SandboxEnv } from "../src/main-loop.ts";
import { containerSkip, type SimRuntime, simRuntime, statePodman, testerSays } from "./support.ts";
import sandboxImage from "../image.json";
import { ABOUT, ended, open, records, scriptedModel, until } from "./bash-support.ts";

const IMAGE = process.env.LAMO_SANDBOX_BUN_IMAGE ?? `${sandboxImage.name}:${sandboxImage.tag}`;

const available = (await containerSkip("bash container tests", IMAGE)) === null;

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

	test("an answer says which earlier stage of the last pipeline failed, but not a stage ended by SIGPIPE when a later one stopped reading", async () =>
		withContainer(async (_t, _envs, _broker, start) => {
			const model = scriptedModel((heard) =>
				heard === "Chat from tester: go"
					? [
							fauxToolCall("bash", { command: "echo first; (echo boom; exit 2) | (cat; exit 3) | tail -5" }),
							fauxToolCall("bash", { command: "yes | head -1" }),
							fauxToolCall("bash", { command: "true | exit 4" }),
						]
					: [],
			);

			const loop = await start(model, 5_000);

			await loop.deliver(testerSays("go"));
			await until(() => model.results.length === 3);
			await loop.stop();

			expect(model.results).toEqual([
				{ text: "exit code 0. Output (tail of /work/.bash/1.log):\nfirst\nboom\n[pipeline: stage 1 of 3 exited 2, stage 2 of 3 exited 3; the exit code is the last stage's]\n", isError: false },
				{ text: "exit code 0. Output (tail of /work/.bash/2.log):\ny\n", isError: false },
				{ text: "exit code 4. Output (tail of /work/.bash/3.log):\n", isError: true },
			]);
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
