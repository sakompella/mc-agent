import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { deciderModel } from "../src/models/decider.ts";
import type { EvalRequest } from "../src/repl.ts";
import type { TraceLine } from "../src/trace.ts";
import { Result } from "better-result";
import { systemClock } from "../src/bridge/clock.ts";
import type { GamePortV2 } from "../src/bridge/port.ts";
import { imageRef } from "../src/launcher.ts";
import { runLayout, startRuntime } from "../src/runtime.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { ask, hostLaunch, hostUnshare, rawExecution, readTrace, SIM_ABOUT, SIM_IMAGE_ID, type SimRuntime, simRuntime } from "./support.ts";

const SDK_SOURCE = join(import.meta.dir, "..", "..", "mcsdk");

/** One lease of a hold, in milliseconds: the longest the mod keeps keys held without a renewal. */
const LEASE_MS = 250;

const evaluation = (code: string, more: Partial<EvalRequest> = {}): EvalRequest => ({ code, timeoutMs: 5000, takeControl: false, supersede: false, startedBy: null, ...more });

const run = (program: string, more: { takeControl?: boolean; timeLimitMs?: number | null } = {}) => ({ program, args: null, takeControl: more.takeControl ?? true, timeLimitMs: more.timeLimitMs ?? null, startedBy: null });

const WALKS = `import { mcsdk } from "mcsdk";

for (;;) await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 300 });
`;

/** Walks like `WALKS` but ignores SIGTERM, so only the revoke stops its input until its container is killed. */
const WALKS_THROUGH_SIGTERM = `import { mcsdk } from "mcsdk";

process.removeAllListeners("SIGTERM");
process.on("SIGTERM", () => undefined);
for (;;) await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 300 });
`;

/** How long a handoff of control may take against the simulator, in milliseconds: the round trip of the stop that releases the old holder's keys. Well under a lease or a walk's hold. */
const HANDOFF_MS = 100;

/** The wall-clock time of a reading of the simulator's clock (`performance.now`), to compare with the UTC times of a job record. */
const wallOf = (clockMs: number): number => performance.timeOrigin + clockMs;

/** Whether `commandId` names an input of one of the job's executions. */
const ofJob = (t: SimRuntime, job: string) => (commandId: string): boolean => (t.runtime.program.status(job)?.record.executions ?? []).some((execution) => commandId.startsWith(`${execution}.`));

const waitFor = async (held: () => boolean, ms = 3000): Promise<void> => {
	const until = performance.now() + ms;

	while (!held() && performance.now() < until) await Bun.sleep(5);
};

describe("the REPL, against the game simulator", () => {
	let t: SimRuntime;

	beforeAll(async () => {
		t = await simRuntime();
	});

	afterAll(async () => {
		await t.stop();
	});

	test("state lives across evaluations; the last value, logs, an exception and an unserializable value come back in the fixed result", async () => {
		const { repl } = t.runtime;

		expect((await repl.eval(evaluation(`const base: number = 40; console.log("base is", base); base + 1`))).unwrap()).toMatchObject({ ok: true, result: 41, logs: ["base is 40"], error: null, activeActions: [] });
		expect((await repl.eval(evaluation("function twice(n: number) { return n * 2 }\ntwice(base)"))).unwrap()).toMatchObject({ ok: true, result: 80 });
		expect((await repl.eval(evaluation("twice(1)"))).unwrap()).toMatchObject({ ok: true, result: 2 });
		expect((await repl.eval(evaluation(`throw new RangeError("out")`))).unwrap()).toMatchObject({ ok: false, result: null, error: { kind: "exception", message: expect.stringContaining("RangeError: out") } });
		expect((await repl.eval(evaluation("() => base"))).unwrap()).toMatchObject({ ok: false, error: { kind: "unserializable-result" } });
		expect((await repl.eval(evaluation("let nothing; nothing"))).unwrap()).toMatchObject({ ok: true, result: null });
		expect((await repl.eval(evaluation(`import { mcsdk } from "mcsdk"; typeof mcsdk.core.observe`))).unwrap()).toMatchObject({ ok: true, result: "function" });
	});

	test.each([
		["for", `for (let i = 0; i < 3; i++) { await Promise.resolve(); console.log(i); }`, null, ["0", "1", "2"]],
		["for-of", `for (const i of [0, 1, 2]) { await Promise.resolve(); console.log(i); }`, null, ["0", "1", "2"]],
		["while", `let remaining = 3; while (remaining > 0) { await Promise.resolve(); console.log(--remaining); }`, null, ["2", "1", "0"]],
		["block", `const blockMarker = "block"; { await Promise.resolve(); console.log(blockMarker); }`, null, ["block"]],
		["bare await", `await Promise.resolve(42)`, 42, []],
	] as const)("an evaluation ending in %s with await completes with its logs and result", async (_kind, code, result, logs) => {
		expect((await t.runtime.repl.eval(evaluation(code))).unwrap()).toMatchObject({ ok: true, result, logs: [...logs], error: null, activeActions: [] });
	});

	test("an evaluation is refused while another runs, unless it supersedes it; the superseded one says so", async () => {
		const { repl } = t.runtime;
		const slow = repl.eval(evaluation(`await Bun.sleep(2000); "slow"`));

		await Bun.sleep(100);
		expect((await repl.eval(evaluation("1"))).isErr()).toBe(true);
		expect((await repl.eval(evaluation("2", { supersede: true }))).unwrap()).toMatchObject({ ok: true, result: 2 });
		expect((await slow).unwrap()).toMatchObject({ ok: false, error: { kind: "superseded" } });
	});

	test("an evaluation that times out loses control first: its hold ends at once, and the REPL keeps its state", async () => {
		const { repl } = t.runtime;
		const timingOut = repl.eval(evaluation(`void mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 8000 }); await Bun.sleep(8000)`, { takeControl: true, timeoutMs: 500 }));

		await waitFor(() => t.sim.heldKeys.length > 0);
		expect(t.sim.heldKeys).toEqual(["forward"]);
		expect((await timingOut).unwrap()).toMatchObject({ ok: false, error: { kind: "timeout" } });
		await waitFor(() => t.sim.heldKeys.length === 0, HANDOFF_MS);
		expect(t.sim.heldKeys).toEqual([]);
		expect((await repl.eval(evaluation("(await mcsdk.core.control.status()).ok && base"))).unwrap()).toMatchObject({ ok: true, result: 40 });
		expect((await repl.eval(evaluation(`await mcsdk.core.look({ yaw: 5, pitch: 0 })`))).unwrap()).toMatchObject({ result: { ok: false, error: { kind: "NoControl" } } });
	});

	test("input an evaluation left in flight goes on after its answer, until the next evaluation starts", async () => {
		const { repl } = t.runtime;
		const moving = (await repl.eval(evaluation(`void mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 8000 }); await Bun.sleep(200); "moving"`, { takeControl: true }))).unwrap();

		expect(moving).toMatchObject({ ok: true, activeActions: [{ kind: "move", args: { forward: 1, strafe: 0, durationMs: 8000 } }] });
		await Bun.sleep(300);
		expect(t.sim.heldKeys).toEqual(["forward"]);
		expect((await repl.eval(evaluation("(await mcsdk.core.control.status()).ok"))).unwrap()).toMatchObject({ ok: true, result: true, activeActions: [] });
		await waitFor(() => t.sim.heldKeys.length === 0, HANDOFF_MS);
		expect(t.sim.heldKeys).toEqual([]);
	});

	test("property: however an evaluation finishes or is abandoned, its later input never applies, even after a newer evaluation takes control, its game action is NoControl while it can still observe, and its output stays out of that one's logs", async () => {
		const { repl } = t.runtime;

		const lateCalls = `(async () => {
	const looked = await mcsdk.core.look({ yaw: 17, pitch: 0 });
	const seen = await mcsdk.core.observe();
	console.log("late");
	return { look: looked.ok || looked.error.kind, observe: seen.ok };
})()`;

		await hegel.testAsync(
			async (tc) => {
				const how = tc.draw(gs.sampledFrom<"finish" | "supersede" | "timeout" | "cancel">(["finish", "supersede", "timeout", "cancel"]));
				const lateMs = tc.draw(gs.integers({ minValue: 0, maxValue: 300 }));
				const abandoned = repl.eval(evaluation(`import { mcsdk } from "mcsdk"; globalThis.lateResult = Bun.sleep(${150 + lateMs}).then(() => ${lateCalls}); ${how === "finish" ? "" : "await Bun.sleep(5000);"} "late"`, { takeControl: true, timeoutMs: how === "timeout" ? 100 : 5000 }));

				await Bun.sleep(100);

				if (how === "cancel") await repl.cancel();

				if (how === "timeout" || how === "finish") await abandoned;
				const applied = t.sim.applied.length;
				const newer = (await repl.eval(evaluation(`await Bun.sleep(${lateMs + 300}); "newer"`, { takeControl: true, supersede: how === "supersede" }))).unwrap();

				expect((await abandoned).unwrap()).toMatchObject(how === "finish" ? { ok: true, result: "late" } : { ok: false, error: { kind: { supersede: "superseded", timeout: "timeout", cancel: "cancelled" }[how] } });
				expect(newer).toMatchObject({ ok: true, result: "newer", logs: [] });
				expect((await repl.eval(evaluation("await globalThis.lateResult.finally(() => delete globalThis.lateResult)"))).unwrap()).toMatchObject({ ok: true, result: { look: "NoControl", observe: true }, logs: [] });
				expect(t.sim.applied.length).toBe(applied);
			},
			{ testCases: 8 },
		);
	}, 60_000);

	test("stopping the REPL answers the running evaluation as cancelled, after its keys are released", async () => {
		const { repl } = t.runtime;
		const walking = repl.eval(evaluation(`import { mcsdk } from "mcsdk"; await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 8000 })`, { takeControl: true }));

		await waitFor(() => t.sim.heldKeys.length > 0);
		await repl.stop();
		await waitFor(() => t.sim.heldKeys.length === 0, HANDOFF_MS);
		expect(t.sim.heldKeys).toEqual([]);
		expect((await Promise.race([walking, Bun.sleep(300).then(() => null)]))?.unwrap()).toMatchObject({ ok: false, error: { kind: "cancelled" } });
	});

	test("an evaluation stuck in a loop is killed after its timeout, and the next one starts a new REPL with no state", async () => {
		const { repl } = t.runtime;

		expect((await repl.eval(evaluation("for (;;) {}", { timeoutMs: 300 }))).unwrap()).toMatchObject({ ok: false, error: { kind: "timeout", message: expect.stringContaining("state is gone") } });
		expect((await repl.eval(evaluation("typeof base"))).unwrap()).toMatchObject({ ok: true, result: "undefined" });
	});
});

describe("jobs, against the game simulator", () => {
	let t: SimRuntime;

	beforeAll(async () => {
		t = await simRuntime();
	});

	afterAll(async () => {
		await t.stop();
	});

	test("program.run answers at once; the job walks and finishes, and its record keeps the exact source, its stdout and its arguments", async () => {
		const source = `import { mcsdk } from "mcsdk";\n\nconsole.log("args", process.argv[2]);\nconst moved = await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 600 });\nconsole.log(moved.ok && moved.value.ended);\n`;

		t.write("walk.ts", source);
		const { job } = (await t.runtime.program.run({ ...run("walk.ts"), args: { steps: 3 } })).unwrap();

		expect(t.runtime.program.status(job)?.record.state).toBe("starting");
		await waitFor(() => t.sim.heldKeys.length > 0);
		expect(t.sim.heldKeys).toEqual(["forward"]);
		const record = await t.runtime.program.ended(job);
		const blob = (name: string) => readFileSync(join(t.runtime.layout.blobs, name), "utf8");

		expect(record).toMatchObject({ job, run: "run-1", program: "walk.ts", args: { steps: 3 }, state: "finished", exit: { code: 0 }, spendUsd: 0 });
		expect(record?.sourceHash).toBe(new Bun.CryptoHasher("sha256").update(source).digest("hex"));
		expect(blob(record?.sourceHash ?? "")).toBe(source);
		expect(blob(record?.stdout?.sha256 ?? "")).toBe(`args {"steps":3}\nduration\n`);
		expect(record?.controlHeld).toHaveLength(1);
		expect(JSON.parse(readFileSync(join(t.runtime.layout.jobs, `${job}.json`), "utf8"))).toEqual(record);
	});

	test("a job's status does not slow down as the run's trace grows", async () => {
		t.write("waits.ts", "await Bun.sleep(60_000);\n");
		const { job } = (await t.runtime.program.run(run("waits.ts", { takeControl: false }))).unwrap();
		const at = new Date().toISOString();
		const noise: TraceLine = { run: "run-1", execution: "another", span: "noise", parent: null, kind: "log", name: "probe.noise", start: at, end: at, status: "ok", attrs: {} };

		appendFileSync(t.runtime.layout.trace, `${JSON.stringify(noise)}\n`.repeat(100_000));
		const started = performance.now();

		for (let read = 0; read < 20; read++) expect(t.runtime.program.status(job)?.log).toEqual([]);
		expect(performance.now() - started).toBeLessThan(250);
		await t.runtime.program.cancel(job, "cancel");
	});

	test("a job that throws failed; one whose process is killed crashed; one past its time limit timed out", async () => {
		const { program } = t.runtime;

		t.write("throws.ts", `throw new Error("no luck");\n`);
		t.write("waits.ts", "await Bun.sleep(60_000);\n");
		const throws = (await program.run(run("throws.ts", { takeControl: false }))).unwrap();
		const killed = (await program.run({ ...run("waits.ts", { takeControl: false }), args: 1 })).unwrap();
		const limited = (await program.run(run("waits.ts", { takeControl: false, timeLimitMs: 500 }))).unwrap();

		await waitFor(() => program.status(killed.job)?.record.state === "running");
		await Bun.sleep(200);
		await t.started.find(({ command }) => command.at(-2) === "1")?.container.kill();
		const [failed, crashed, timedOut] = await Promise.all([throws, killed, limited].map(({ job }) => program.ended(job)));

		expect(failed).toMatchObject({ state: "failed", exit: { code: 1 } });
		expect(readFileSync(join(t.runtime.layout.blobs, failed?.stderr?.sha256 ?? ""), "utf8")).toContain("no luck");
		expect(crashed).toMatchObject({ state: "crashed", exit: { code: 137 } });
		expect(timedOut).toMatchObject({ state: "timed-out" });
	});

	test("a job without control gets NoControl for a move and can still observe", async () => {
		t.write("watches.ts", `import { mcsdk } from "mcsdk";\n\nconst seen = await mcsdk.core.observe();\nconst moved = await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 100 });\nconsole.log(seen.ok, moved.ok || moved.error.kind);\n`);
		const { job } = (await t.runtime.program.run(run("watches.ts", { takeControl: false }))).unwrap();
		const record = await t.runtime.program.ended(job);

		expect(readFileSync(join(t.runtime.layout.blobs, record?.stdout?.sha256 ?? ""), "utf8")).toBe("true NoControl\n");
		expect(record?.controlHeld).toEqual([]);
	});

	test("a job that takes control preempts the one holding it: the first one's keys are released at once and it ends preempted", async () => {
		const { program } = t.runtime;

		t.write("walks.ts", WALKS);
		const first = (await program.run(run("walks.ts"))).unwrap();

		await waitFor(() => t.sim.heldKeys.length > 0);
		const second = (await program.run(run("walks.ts"))).unwrap();
		const preempted = await program.ended(first.job);
		const firstHolds = () => t.sim.holds.filter((hold) => ofJob(t, first.job)(hold.commandId));

		await waitFor(() => firstHolds().every((hold) => hold.toClock !== null), HANDOFF_MS);
		const releasedBy = wallOf(Math.max(...firstHolds().map((hold) => hold.toClock ?? Number.POSITIVE_INFINITY)));

		expect(preempted).toMatchObject({ state: "preempted", endReason: `preempted by ${second.job}` });
		expect(releasedBy - Date.parse(preempted?.controlHeld[0]?.to ?? "")).toBeLessThan(HANDOFF_MS);
		await waitFor(() => t.sim.holds.some((hold) => ofJob(t, second.job)(hold.commandId)));
		expect(t.sim.heldKeys).toEqual(["forward"]);
		expect(await program.cancel(second.job, "cancel")).toMatchObject({ state: "cancelled" });
		await waitFor(() => t.sim.heldKeys.length === 0, HANDOFF_MS);
		expect(t.sim.heldKeys).toEqual([]);
	});

	test("a job whose control another execution takes while the run is paused ends preempted, before the pause ends", async () => {
		const { program, layout } = t.runtime;

		t.write("walks.ts", WALKS);
		const walking = (await program.run(run("walks.ts"))).unwrap();

		await waitFor(() => t.sim.heldKeys.length > 0);
		await ask(layout.runtimeSocket, JSON.stringify({ id: "pause", kind: "control.pause" }));
		const other = await rawExecution(layout.socket);

		try {
			await other.send({ id: "take", kind: "control.take" });
			expect(await program.ended(walking.job)).toMatchObject({ state: "preempted", endReason: `preempted by ${other.execution}` });
		} finally {
			await ask(layout.runtimeSocket, JSON.stringify({ id: "resume", kind: "control.resume" }));
			other.socket.destroy();
		}
	});

	test("cancel ends even a job that ignores SIGTERM in a loop: it is killed after the grace, and its keys go with its connection", async () => {
		const { program } = t.runtime;

		t.write("stubborn.ts", `import { mcsdk } from "mcsdk";\n\nprocess.removeAllListeners("SIGTERM");\nprocess.on("SIGTERM", () => undefined);\nvoid mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 8000 });\nawait Bun.sleep(300);\nfor (;;) {}\n`);
		const { job } = (await program.run(run("stubborn.ts"))).unwrap();

		await waitFor(() => t.sim.heldKeys.length > 0);
		await Bun.sleep(400);
		const cancelling = program.cancel(job, "cancel");

		await waitFor(() => t.sim.heldKeys.length === 0, 1000 + HANDOFF_MS);
		expect(t.sim.heldKeys).toEqual([]);
		expect(await cancelling).toMatchObject({ state: "cancelled", exit: { code: 137 } });
	});

	test("an evaluation that takes control preempts the job holding it", async () => {
		const first = (await t.runtime.program.run(run("walks.ts"))).unwrap();

		await waitFor(() => t.sim.heldKeys.length > 0);
		expect((await t.runtime.repl.eval(evaluation(`import { mcsdk } from "mcsdk"; (await mcsdk.core.control.status())`, { takeControl: true }))).unwrap()).toMatchObject({ result: { ok: true, value: { held: true } } });
		expect(await t.runtime.program.ended(first.job)).toMatchObject({ state: "preempted" });
	});
});

describe("a run's documentation", () => {
	test("is generated whatever directory the caller runs from", async () => {
		const from = process.cwd();

		process.chdir(tmpdir());

		try {
			const t = await simRuntime();

			expect(readdirSync(join(t.runtime.layout.docs, "api"))).toContain("index.d.ts");
			await t.stop();
		} finally {
			process.chdir(from);
		}
	});

	test("declares the SDK's exported types with their doc comments", async () => {
		const t = await simRuntime();

		try {
			const documented = [...readFileSync(join(SDK_SOURCE, "src", "types.ts"), "utf8").matchAll(/^\/\*\* .+ \*\/(?=\nexport type )/gm)].map((match) => match[0]);
			const declared = readFileSync(join(t.runtime.layout.docs, "api", "types.d.ts"), "utf8");

			expect(documented.length).toBeGreaterThan(0);
			expect(documented.filter((comment) => !declared.includes(comment))).toEqual([]);
		} finally {
			await t.stop();
		}
	});
});

describe("a job's spend", () => {
	test("is what its own paid model calls cost, a billed malformed answer included, and not another job's", async () => {
		const decisions = Bun.serve({
			port: 0,
			fetch: async (request) => {
				const malformed = (await request.text()).includes("malformed");

				return Response.json({ answers: { decision: { probabilities: malformed ? { other: 1 } : { left: 0.8, right: 0.2 } } }, usage: { input_tokens: 10, output_tokens: 2, cost: 0.1 } });
			},
		});

		const t = await simRuntime({ aiConfig: { aliases: { fast: { route: "openrouter-decider", model: deciderModel().id } } }, env: { OPENROUTER_API_KEY: "fake-secret", OPENROUTER_BASE_URL: `http://127.0.0.1:${decisions.port}` } });

		t.write("decides.ts", `import { mcsdk } from "mcsdk";\n\nconst choices = { left: "go left", right: "go right" };\nconst answers = [await mcsdk.decision.query({ model: "fast", prompt: "well formed", choices }), await mcsdk.decision.query({ model: "fast", prompt: "malformed", choices })];\nconsole.log(JSON.stringify(answers.map((answer) => answer.ok || answer.error.kind)));\n`);
		t.write("idle.ts", "await Bun.sleep(100);\n");
		const [paid, idle] = await Promise.all(["decides.ts", "idle.ts"].map(async (program) => t.runtime.program.ended((await t.runtime.program.run(run(program, { takeControl: false }))).unwrap().job)));

		expect(readFileSync(join(t.runtime.layout.blobs, paid?.stdout?.sha256 ?? ""), "utf8")).toBe(`[true,"ModelError"]\n`);
		expect(paid?.spendUsd).toBeCloseTo(0.2, 10);
		expect(idle?.spendUsd).toBe(0);
		await t.stop();
		decisions.stop(true);
	});
});

type Step = { kind: "run"; takeControl: boolean } | { kind: "cancel"; job: number; reason: "cancel" | "preempt" } | { kind: "die"; job: number } | { kind: "wait"; ms: number };

/** Whether `line` is the broker's trace of `execution` losing control: another execution's take, its own release, or its end. The input sent before it may still apply until then. */
const tookControlFrom = (line: TraceLine, execution: string): boolean =>
	(line.name === "control.take" && line.attrs.previous === execution && line.execution !== execution) || (line.name === "control.release" && line.execution === execution && line.attrs.released === true) || (line.kind === "execution" && line.execution === execution);

/** How far apart the runtime's UTC times and the simulator's clock may be, in milliseconds. */
const CLOCK_SLACK_MS = 5;

describe("ownership under any interleaving", () => {
	test("property: for any runs, cancels, preemptions and process deaths, no input of a job applies after it lost control, and its keys go within one lease", async () => {
		const t = await simRuntime();
		let applied = 0;

		t.write("stubborn-walks.ts", WALKS_THROUGH_SIGTERM);

		await hegel.testAsync(
			async (tc) => {
				const steps = tc.draw(
					gs.arrays(
						gs.oneOf<Step>(
							gs.sampledFrom([true, true, false]).map((takeControl) => ({ kind: "run", takeControl })),
							gs.tuples(gs.integers({ minValue: 0, maxValue: 3 }), gs.sampledFrom<"cancel" | "preempt">(["cancel", "preempt"])).map(([job, reason]) => ({ kind: "cancel", job, reason })),
							gs.integers({ minValue: 0, maxValue: 3 }).map((job) => ({ kind: "die", job })),
							gs.integers({ minValue: 0, maxValue: 400 }).map((ms) => ({ kind: "wait", ms })),
						),
						{ minSize: 2, maxSize: 7 },
					),
				);

				const jobs: string[] = [];
				const diedAt = new Map<string, number>();
				const pending: Promise<unknown>[] = [];

				for (const step of steps) {
					if (step.kind === "wait") await Bun.sleep(step.ms);

					if (step.kind === "run") {
						const { job } = (await t.runtime.program.run({ ...run("stubborn-walks.ts", { takeControl: step.takeControl }), args: jobs.length })).unwrap();

						jobs.push(job);
						await waitFor(() => t.sim.applied.some((applied) => ofJob(t, job)(applied.commandId)) || t.runtime.program.status(job)?.record.endedAt !== null, step.takeControl ? 3000 : 300);
					}

					const index = step.kind === "cancel" || step.kind === "die" ? step.job % Math.max(jobs.length, 1) : -1;
					const job = jobs[index];

					if (job !== undefined && step.kind === "cancel") pending.push(t.runtime.program.cancel(job, step.reason));
					const process = step.kind === "die" ? t.started.find(({ command }) => command.at(-2) === String(index)) : undefined;

					if (job !== undefined && process !== undefined && !diedAt.has(job)) {
						diedAt.set(job, wallOf(performance.now()));
						pending.push(process.container.kill());
					}
				}

				await Promise.all(pending);
				await Bun.sleep(LEASE_MS);
				await Promise.all(jobs.map((job) => t.runtime.program.cancel(job, "cancel")));
				applied += t.sim.applied.filter((input) => jobs.some((job) => ofJob(t, job)(input.commandId))).length;

				const trace = readTrace(t.runtime.layout.trace);

				for (const job of jobs) {
					const held = (t.runtime.program.status(job)?.record.controlHeld.length ?? 0) > 0;
					const executions = t.runtime.program.status(job)?.record.executions ?? [];
					const revokedAt = held ? Math.min(...trace.filter((line) => executions.some((execution) => tookControlFrom(line, execution))).map((line) => Date.parse(line.end ?? line.start))) : Number.NEGATIVE_INFINITY;
					const releaseBy = Math.min(revokedAt, diedAt.get(job) ?? Number.POSITIVE_INFINITY) + LEASE_MS;
					const mine = ofJob(t, job);

					expect(t.sim.applied.filter((applied) => mine(applied.commandId) && wallOf(applied.appliedClock) > revokedAt + CLOCK_SLACK_MS)).toEqual([]);
					expect(t.sim.holds.filter((hold) => mine(hold.commandId) && wallOf(hold.toClock ?? Number.POSITIVE_INFINITY) > releaseBy + CLOCK_SLACK_MS)).toEqual([]);
				}

				t.started.length = 0;
			},
			{ testCases: 15 },
		);
		expect(applied).toBeGreaterThan(0);
		await t.stop();
	}, 240_000);
});

test("the runtime writes its manifest before it first asks anything of the game", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-test-")));
	const manifest = runLayout(root, "first").manifest;
	const sim = new GameSim({ clock: systemClock, world: new World() });
	const manifestWhenAsked: boolean[] = [];

	const asked = <T>(answer: () => T): T => {
		manifestWhenAsked.push(existsSync(manifest));

		return answer();
	};

	const port: GamePortV2 = {
		capabilities: () => asked(() => sim.capabilities()),
		time: () => asked(() => sim.time()),
		newestFrame: () => asked(() => sim.newestFrame()),
		readScreen: () => asked(() => sim.readScreen()),
		acquire: (session) => asked(() => sim.acquire(session)),
		submit: (command) => asked(() => sim.submit(command)),
		revoke: (session, generation) => asked(() => sim.revoke(session, generation)),
		status: (session) => asked(() => sim.status(session)),
		readChat: (after) => asked(() => sim.readChat(after)),
		sendChat: (id, text) => asked(() => sim.sendChat(id, text)),
	};

	void sim.start();
	const runtime = (await startRuntime({ runsRoot: root, run: "first", image: imageRef("unused.test/image:1").unwrap(), port, clock: systemClock, about: SIM_ABOUT, launch: hostLaunch([]), unshare: hostUnshare, inspectImage: async () => Result.ok(SIM_IMAGE_ID) })).unwrap();

	expect(manifestWhenAsked.length).toBeGreaterThan(0);
	expect(manifestWhenAsked.every(Boolean)).toBe(true);
	await runtime.stop();
	sim.stop();
	rmSync(root, { recursive: true, force: true });
});
