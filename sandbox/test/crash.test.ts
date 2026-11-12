import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BashRecord, parseBashRecord } from "../src/bash.ts";
import { pinnedPodman, checkPodman, runLabel } from "../src/launcher.ts";
import { type Manifest, parseManifest } from "../src/manifest.ts";
import { runLayout } from "../src/runtime.ts";
import { ClaudeRoute, type RouteReply } from "./sim/claude-route.ts";
import { ModBridge } from "./sim/mod-bridge.ts";
import { runIn, SANDBOX_DIR, statePodman } from "./support.ts";
import sandboxImage from "../image.json";

const IMAGE = process.env.LAMO_SANDBOX_BUN_IMAGE ?? `${sandboxImage.name}:${sandboxImage.tag}`;

const skipReason = async (): Promise<string | null> => {
	if (pinnedPodman().isErr()) return "the pinned Podman binary is unavailable; run inside nix develop";

	if ((await checkPodman(process.env)).isErr()) return null;

	return (await statePodman(["image", "exists", IMAGE])).code === 0 ? null : `image ${IMAGE} is not in the launcher's store; build and load it as described in sandbox/README.md`;
};

const skip = await skipReason();

if (skip !== null) console.warn(`SKIPPED crash container tests: ${skip}`);

const TOKEN = "crash-test-token";

const WALK = `import { mcsdk } from "mcsdk";

await mcsdk.core.takeControl();

for (;;) await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 5000 });
`;

const until = async (held: () => boolean, what: string, ms = 30_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held()) {
		if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(20);
	}
};

type Report = { fence: string | null; containers: string[]; bash: number[]; executions: string[]; manifest: Manifest["status"] | null };

/**
 * One run of the real CLI, `agent` or `program run`, in its own process, against a mod bridge and a Claude route in this one: `script` answers the main loop's requests.
 * `reconcile` runs `reconcile RUN_DIR` in another process and answers what it printed.
 */
const cliRun = (root: string, run: string, command: "agent" | "program", script: (n: number) => RouteReply = () => "hang", source = WALK) => {
	const bridge = new ModBridge(TOKEN);
	const route = new ClaudeRoute(script);
	const tokenFile = join(root, `${run}.token`);
	const aiConfig = join(root, `${run}.ai.json`);
	const spec = join(root, `${run}.spec.json`);
	const program = join(root, `${run}.ts`);
	const layout = runLayout(root, run);

	writeFileSync(tokenFile, TOKEN);
	writeFileSync(aiConfig, JSON.stringify({ aliases: { main: { route: "anthropic", model: "claude-opus-5-5" } } }));
	writeFileSync(spec, JSON.stringify({ play: { kind: "free", objective: "walk" }, seconds: 600, agent: { spend_cap_usd: 10 } }));
	writeFileSync(program, source);
	const common = ["--runs-root", root, "--run-id", run, "--image", IMAGE, "--bridge", bridge.url, "--token-file", tokenFile, "--liveeval-set", "crash_set"];

	const proc = Bun.spawn(["bun", "src/cli.ts", ...(command === "agent" ? ["agent", ...common, "--config", spec, "--ai-config", aiConfig] : ["program", "run", ...common, program])], {
		cwd: SANDBOX_DIR,
		env: { ...process.env, ANTHROPIC_BASE_URL: route.url, ANTHROPIC_API_KEY: "fake-key" },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});

	const labelled = async (): Promise<string[]> =>
		(await statePodman(["ps", "--all", "--filter", `label=lamo.run=${runLabel(layout.dir)}`, "--format", "{{.Names}}"])).stdout.split("\n").filter((name) => name !== "");

	const reconcile = async (): Promise<{ code: number; report: Report; stderr: string }> => {
		const ran = await runIn(["bun", "src/cli.ts", "reconcile", layout.dir]);

		return { code: ran.code, report: JSON.parse(ran.stdout), stderr: ran.stderr };
	};

	const bashRecords = (): BashRecord[] =>
		existsSync(layout.bash)
			? readdirSync(layout.bash)
					.filter((name) => name.endsWith(".json"))
					.map((name) => parseBashRecord(readFileSync(join(layout.bash, name), "utf8")).unwrap())
			: [];

	const manifest = (): Manifest => parseManifest(readFileSync(layout.manifest, "utf8")).unwrap();

	return {
		bridge,
		route,
		layout,
		proc,
		labelled,
		reconcile,
		bashRecords,
		manifest,
		kill: async () => {
			proc.kill("SIGKILL");
			await proc.exited;
		},
		close: () => {
			bridge.stop();
			route.stop();
		},
	};
};

/** What every crash must come to after `reconcile`: no container of the run left, no bash command without an end, the keys released, a second reconcile finding nothing to do and changing nothing. */
const settledTwice = async (t: ReturnType<typeof cliRun>, first: { code: number; report: Report; stderr: string }) => {
	expect(first.code).toBe(0);
	expect(first.stderr).toContain("bun run liveeval --set crash_set restore");
	expect(await t.labelled()).toEqual([]);
	expect(t.bashRecords().every((record) => record.end !== null)).toBe(true);
	expect(t.bridge.held).toEqual([]);
	const manifestBytes = readFileSync(t.layout.manifest, "utf8");
	const traceBytes = existsSync(t.layout.trace) ? readFileSync(t.layout.trace, "utf8") : null;
	const second = await t.reconcile();

	expect(second.code).toBe(0);
	expect(second.report).toMatchObject({ containers: [], bash: [], executions: [], manifest: first.report.manifest === "running" ? "interrupted" : first.report.manifest });
	expect(readFileSync(t.layout.manifest, "utf8")).toBe(manifestBytes);
	expect(existsSync(t.layout.trace) ? readFileSync(t.layout.trace, "utf8") : null).toBe(traceBytes);
};

describe.skipIf(skip !== null)(skip === null ? "a runtime killed with SIGKILL, then reconciled" : `a runtime killed with SIGKILL, then reconciled [SKIPPED: ${skip}]`, () => {
	let root = "";

	beforeAll(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "crash-test-")));
	});

	afterAll(async () => {
		await runIn([pinnedPodman().unwrap(), "unshare", "rm", "-rf", root]);
		rmSync(root, { recursive: true, force: true });
	});

	test("at startup: the run is marked interrupted and nothing of it is left", async () => {
		const t = cliRun(root, "startup", "agent");

		try {
			await until(() => existsSync(t.layout.manifest), "the manifest");
			await t.kill();
			const first = await t.reconcile();

			expect(first.report.manifest).toBe("running");
			expect(t.manifest()).toMatchObject({ status: "interrupted", outcome: { interrupted: { reconciledAt: expect.any(String) } } });
			expect(t.manifest()).toMatchObject({
				objective: "walk",
				spec: { play: { kind: "free", objective: "walk" }, seconds: 600, agent: { ai_config: { aliases: { main: { model: "claude-opus-5-5" } } } } },
				compaction: null,
			});
			await settledTwice(t, first);
		} finally {
			t.close();
		}
	}, 120_000);

	test("during a held move: its bash command and execution are interrupted, and the session is ended or had lapsed", async () => {
		const t = cliRun(root, "held-move", "agent", (n): RouteReply =>
			n === 0
				? {
						calls: [
							{ name: "write", input: { path: "walk.ts", content: WALK } },
							{ name: "bash", input: { command: "bun run walk.ts", async: true } },
						],
					}
				: "hang",
		);

		try {
			await until(() => t.bridge.held.includes("forward"), "the held move");
			await t.kill();
			const first = await t.reconcile();

			expect(first.report.fence === "released" || first.report.fence === "not-held").toBe(true);
			expect(first.report.bash).toEqual([1]);
			expect(first.report.executions.length).toBeGreaterThan(0);
			expect(t.bashRecords()[0]?.end?.status).toEqual({ kind: "interrupted" });
			expect(t.bridge.session).toBeNull();
			expect(t.manifest().status).toBe("interrupted");
			await settledTwice(t, first);
		} finally {
			t.close();
		}
	}, 120_000);

	test("while waiting on the model: the running bash command is interrupted", async () => {
		const t = cliRun(root, "model-wait", "agent", (n): RouteReply => (n === 0 ? { calls: [{ name: "bash", input: { command: "sleep 600", async: true } }] } : "hang"));

		try {
			await until(() => t.route.requests >= 2 && t.bashRecords().length === 1, "the second model request");
			await t.kill();
			const first = await t.reconcile();

			expect(first.report.bash).toEqual([1]);
			expect(t.manifest().status).toBe("interrupted");
			await settledTwice(t, first);
		} finally {
			t.close();
		}
	}, 120_000);

	test("during a program run's held move: its container outlives the runtime until reconcile removes it, and its execution is interrupted", async () => {
		const t = cliRun(root, "program-move", "program");

		try {
			await until(() => t.bridge.held.includes("forward"), "the held move");
			await t.kill();
			expect((await t.labelled()).length).toBe(1);
			const first = await t.reconcile();

			expect(first.report.fence === "released" || first.report.fence === "not-held").toBe(true);
			expect(first.report.containers).toHaveLength(1);
			expect(first.report.executions).toHaveLength(1);
			expect(t.manifest().status).toBe("interrupted");
			await settledTwice(t, first);
		} finally {
			t.close();
		}
	}, 120_000);

	test("a program run whose bridge fails the release at stop names the failed step and exits 1", async () => {
		const t = cliRun(
			root,
			"release-fails",
			"program",
			undefined,
			`import { mcsdk } from "mcsdk";\n\nawait mcsdk.core.takeControl();\nawait mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 1500 });\n`,
		);

		try {
			await until(() => t.bridge.held.includes("forward"), "the held move");
			t.bridge.failRelease = true;
			const [code, stderr] = await Promise.all([t.proc.exited, new Response(t.proc.stderr).text()]);

			expect(code).toBe(1);
			expect(stderr).toContain("cleanup step failed: broker: game");
			expect(t.manifest()).toMatchObject({ status: "finished", stopFailures: [{ step: "broker: game" }] });
		} finally {
			t.close();
		}
	}, 120_000);

	test("during stop: whatever step the stop reached, the run is settled", async () => {
		const t = cliRun(root, "stopping", "agent", (n): RouteReply => (n === 0 ? { calls: [{ name: "bash", input: { command: "sleep 600", async: true } }] } : "hang"));

		try {
			await until(() => t.route.requests >= 2 && t.bashRecords().length === 1, "the second model request");
			t.proc.kill("SIGTERM");
			await until(() => t.route.aborted >= 1, "the stop to abort the model request");
			await t.kill();
			const first = await t.reconcile();

			expect(["finished", "interrupted"]).toContain(t.manifest().status);
			await settledTwice(t, first);
		} finally {
			t.close();
		}
	}, 120_000);
});

describe.skipIf(skip !== null)(skip === null ? "an agent run its caller finishes" : `an agent run its caller finishes [SKIPPED: ${skip}]`, () => {
	let root = "";

	beforeAll(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "finish-test-")));
	});

	afterAll(async () => {
		await runIn([pinnedPodman().unwrap(), "unshare", "rm", "-rf", root]);
		rmSync(root, { recursive: true, force: true });
	});

	test("on SIGUSR1 during a held move: the keys are released, the post-run turn runs, and the CLI exits 0 with outcome finished", async () => {
		const t = cliRun(root, "finished", "agent", (n): RouteReply =>
			n === 0
				? {
						calls: [
							{ name: "write", input: { path: "walk.ts", content: WALK } },
							{ name: "bash", input: { command: "bun run walk.ts", async: true } },
						],
					}
				: "text",
		);

		try {
			await until(() => t.bridge.held.includes("forward"), "the held move");
			t.proc.kill("SIGUSR1");

			expect(await t.proc.exited).toBe(0);
			expect(t.bridge.held).toEqual([]);
			expect(t.manifest()).toMatchObject({ status: "finished", outcome: { ended: "finished" }, stopFailures: [] });
			expect(
				readFileSync(t.layout.trace, "utf8")
					.split("\n")
					.filter((line) => line.includes('"kind":"phase"'))
					.map((line) => JSON.parse(line).name),
			).toEqual(["post-run"]);
			expect(await t.labelled()).toEqual([]);
		} finally {
			t.close();
		}
	}, 180_000);
});
