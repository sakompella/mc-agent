import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Result } from "better-result";
import type { BashRecord } from "../src/bash.ts";
import { runLabel } from "../src/launcher.ts";
import { processStart, reconcile, type ReconcileDeps, writeHostRecord } from "../src/reconcile.ts";
import type { RunLayout } from "../src/runtime.ts";
import { openTraceFile, readTraceFile } from "../src/trace.ts";
import { ModBridge } from "./sim/mod-bridge.ts";
import { tempRun } from "./support.ts";

const TOKEN = "reconcile-test-token";

/** A pid no process has: one that ran and was reaped. */
const deadPid = async (): Promise<number> => {
	const proc = Bun.spawn(["true"]);

	await proc.exited;

	return proc.pid;
};

/** The launcher's containers, as a set of names under each run label: removing a run's takes them all. */
const fakeContainers = (running: Map<string, string[]>): ReconcileDeps => ({
	removeContainers: async (run) => {
		const names = running.get(run) ?? [];

		running.delete(run);

		return Result.ok(names);
	},
});

const bashRecord = (id: number, ended: boolean): BashRecord => ({
	schemaVersion: 1,
	id,
	command: "sleep 600",
	mode: "async",
	span: `b${id}`,
	parent: "p",
	log: `/work/.bash/${id}.log`,
	timeoutS: null,
	startedAt: "2026-10-25T00:00:00.000Z",
	end: ended ? { at: "2026-10-25T00:00:01.000Z", status: { kind: "exited", code: 0 }, tail: "", event: true, lastInFlight: null } : null,
});

/** A run whose runtime died: its host record names `session` on `bridge`, its manifest says `running`, and it has bash records and executions, some of them never ended. */
const deadRun = async (layout: RunLayout, bridge: ModBridge, session: string, bash: boolean[], executions: boolean[]) => {
	const tokenFile = join(layout.dir, "token");

	writeFileSync(tokenFile, TOKEN);
	writeHostRecord(layout.host, { pid: await deadPid(), pidStart: "1", containers: runLabel(layout.dir), controlSession: session, bridge: { url: bridge.url, tokenFile }, liveevalSet: "lamo_b" });
	writeFileSync(layout.manifest, JSON.stringify({ run: "run-1", status: "running", outcome: null }));
	mkdirSync(layout.bash);
	bash.forEach((ended, i) => writeFileSync(join(layout.bash, `${i + 1}.json`), JSON.stringify(bashRecord(i + 1, ended))));
	const trace = openTraceFile(layout.trace, layout.workspace).unwrap();
	const at = "2026-10-25T00:00:00.000Z";

	executions.forEach((ended, i) => {
		trace.write({ run: "run-1", execution: `x${i}`, span: `r${i}`, parent: `e${i}`, kind: "event", name: "hello", start: at, end: at, status: "ok", attrs: {} }).unwrap();

		if (ended) trace.write({ run: "run-1", execution: `x${i}`, span: `e${i}`, parent: null, kind: "execution", name: "execution", start: at, end: at, status: "ok", attrs: {} }).unwrap();
	});
	trace.close();
};

test("property: reconcile ends the dead run's control session only if it still holds the bridge, marks exactly what was left open, and a second reconcile finds nothing and changes nothing", async () => {
	const bridge = new ModBridge(TOKEN);

	try {
		await hegel.testAsync(
			async (tc) => {
				const replaced = tc.draw(gs.booleans());
				const bash = tc.draw(gs.arrays(gs.booleans(), { maxSize: 4 }));
				const executions = tc.draw(gs.arrays(gs.booleans(), { maxSize: 4 }));
				const containers = tc.draw(gs.arrays(gs.sampledFrom(["main", "fork", "program"]), { maxSize: 3 }));
				const run = tempRun("reconcile-test-");

				try {
					const session = bridge.acquire(["forward"]);
					const newer = replaced ? bridge.acquire(["back"]) : null;

					const running = new Map([
						[runLabel(run.layout.dir), containers],
						["another-run", ["theirs"]],
					]);

					await deadRun(run.layout, bridge, session, bash, executions);
					const first = (await reconcile(run.layout, fakeContainers(running))).unwrap();

					expect(first).toEqual({
						fence: replaced ? "not-held" : "released",
						containers,
						bash: bash.flatMap((ended, i) => (ended ? [] : [i + 1])),
						executions: executions.flatMap((ended, i) => (ended ? [] : [`x${i}`])),
						manifest: "running",
						restore: "bun run liveeval --set lamo_b restore",
						failures: [],
					});
					expect(bridge.session).toBe(newer);
					expect(bridge.held).toEqual(replaced ? ["back"] : []);
					expect(running.get("another-run")).toEqual(["theirs"]);
					expect(JSON.parse(readFileSync(run.layout.manifest, "utf8"))).toMatchObject({ status: "interrupted", outcome: { interrupted: { reconciledAt: expect.any(String) } } });

					const files = [run.layout.manifest, run.layout.trace, ...bash.map((_, i) => join(run.layout.bash, `${i + 1}.json`))].map((path) => readFileSync(path, "utf8"));
					const second = (await reconcile(run.layout, fakeContainers(running))).unwrap();

					expect(second).toEqual({ ...first, fence: "not-held", containers: [], bash: [], executions: [], manifest: "interrupted" });
					expect(bridge.session).toBe(newer);
					expect([run.layout.manifest, run.layout.trace, ...bash.map((_, i) => join(run.layout.bash, `${i + 1}.json`))].map((path) => readFileSync(path, "utf8"))).toEqual(files);
				} finally {
					run.remove();
				}
			},
			{ testCases: 30 },
		);
	} finally {
		bridge.stop();
	}
});

test("reconcile touches nothing of a run whose runtime is alive", async () => {
	const bridge = new ModBridge(TOKEN);
	const run = tempRun("reconcile-test-");

	try {
		const session = bridge.acquire(["forward"]);

		await deadRun(run.layout, bridge, session, [false], [false]);
		writeHostRecord(run.layout.host, { pid: process.pid, pidStart: processStart(process.pid), containers: runLabel(run.layout.dir), controlSession: session, bridge: null, liveevalSet: null });
		const manifest = readFileSync(run.layout.manifest, "utf8");

		expect((await reconcile(run.layout, fakeContainers(new Map()))).isErr()).toBe(true);
		expect(bridge.session).toBe(session);
		expect(readFileSync(run.layout.manifest, "utf8")).toBe(manifest);
	} finally {
		run.remove();
		bridge.stop();
	}
});

test("a trace whose last line a crash cut short: reconcile skips that line, cuts it off and ends the open execution on a line of its own", async () => {
	const bridge = new ModBridge(TOKEN);
	const run = tempRun("reconcile-test-");

	try {
		await deadRun(run.layout, bridge, bridge.acquire(["forward"]), [], [false]);
		appendFileSync(run.layout.trace, '{"run":"run-1","execution":"x0","sp');

		expect((await reconcile(run.layout, fakeContainers(new Map()))).unwrap()).toMatchObject({ executions: ["x0"], failures: [] });
		expect(readTraceFile(run.layout.trace).map((line) => [line.execution, line.kind, line.status])).toEqual([
			["x0", "event", "ok"],
			["x0", "execution", "interrupted"],
		]);
	} finally {
		run.remove();
		bridge.stop();
	}
});
