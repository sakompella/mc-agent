import { describe, expect, test } from "bun:test";
import { fauxToolCall } from "@earendil-works/pi-ai";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../../mcsdk/src/client.ts";
import { hostEnv, readTrace, simRuntime, testerSays } from "./support.ts";
import { ABOUT, type Call, ended, open, records, scriptedModel, until } from "./bash-support.ts";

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
