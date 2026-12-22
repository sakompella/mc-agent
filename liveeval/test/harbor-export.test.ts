import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, relative } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { exportJob, JobDirectoryTaken } from "../src/harbor-export.ts";
import { HUMAN_ENVIRONMENT, uuid5 } from "../src/harbor-results.ts";
import { scrubber } from "../src/harbor-scrub.ts";
import { type Attempt, runRecord, temporary, writeRun } from "./fixtures.ts";

const HARBOR_PYTHON = process.env["HARBOR_PYTHON"];

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

const TRACE = '{"run": "agent", "note": "/home/someone/x.ts on 10.0.0.7"}\n';

interface Fixture {
	readonly root: string;
	readonly runs: string[];
	readonly job: string;
	readonly checkout: string;
}

/** A human's run, a programming agent's run, one the model service rate-limited, one that failed, and a directory with no record. */
const withFixture = async (check: (fixture: Fixture) => Promise<void>) => {
	const [root, remove] = temporary();

	try {
		const runs = join(root, "runs");
		const agent = { ...runRecord({ runId: "agent", task: "table", doneS: 120, capS: 600 }), files: { result: "result.json", trace: "trace.jsonl" } };

		const dirs = [
			writeRun(runs, "human", runRecord({ runId: "human", agent: "human", task: "table", doneS: 200, capS: 600 })),
			writeRun(runs, "agent", agent),
			writeRun(runs, "refused", runRecord({ runId: "refused", task: "table", status: "rate-limited", capS: 600 })),
			writeRun(runs, "failed", runRecord({ runId: "failed", task: "table", capS: 600, failure: { type: "RunFailed", message: "agent failed" } })),
		];

		writeFileSync(join(runs, "agent", "trace.jsonl"), TRACE);
		mkdirSync(join(runs, "unrecorded"));
		const checkout = join(root, "checkout");
		mkdirSync(join(checkout, "run", "sets"), { recursive: true });
		writeFileSync(join(checkout, "run", "site.env"), "MC_SERVER_HOST=secret-build-host\nMC_CLIENT_SSH='ssh deploy@client-box'\n");
		await check({ root, runs: [...dirs, join(runs, "unrecorded")].toSorted(), job: join(root, "jobs", "job"), checkout });
	} finally {
		remove();
	}
};

const exportRuns = (fixture: Fixture, raw = false, job = fixture.job) => Effect.runPromise(exportJob(fixture.runs, job, raw, fixture.checkout, {}).pipe(Effect.provide(BunServices.layer)));

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

const tree = (directory: string): Record<string, string> =>
	Object.fromEntries(
		readdirSync(directory, { recursive: true, encoding: "utf8" })
			.filter((entry) => !readdirSync(directory, { withFileTypes: true }).some((dirent) => dirent.name === entry && dirent.isDirectory()) && existsSync(join(directory, entry)))
			.flatMap((entry) => {
				try {
					return [[entry, readFileSync(join(directory, entry), "utf8")]];
				} catch {
					return [];
				}
			}),
	);

const rewrite = (fixture: Fixture, attempt: Attempt) => writeRun(join(fixture.root, "runs"), attempt.runId, runRecord(attempt));

test("each record becomes a trial with its reward or its error and its tokens", () =>
	withFixture(async (fixture) => {
		const skipped = await exportRuns(fixture);
		expect([...skipped].map(([runDir, reason]) => [relative(fixture.root, runDir), reason])).toEqual([["runs/unrecorded", "no run.json"]]);
		const trial = (runId: string) => json(join(fixture.job, runId, "result.json"));
		expect(Object.fromEntries(["human", "agent", "refused", "failed"].map((runId) => [runId, [trial(runId).verifier_result, trial(runId).exception_info?.exception_type ?? null]]))).toEqual({
			human: [{ rewards: { done: 1 } }, null],
			agent: [{ rewards: { done: 1 } }, null],
			refused: [null, "ApiRateLimitError"],
			failed: [null, "RunFailed"],
		});
		const agent = trial("agent");
		expect([agent.id, agent.task_name, agent.agent_info.model_info, agent.config.agent.override_timeout_sec]).toEqual([
			uuid5("5d0f1c7e-8a52-4c1b-9a3e-6f2b7c41d9a0", "agent"),
			"early_game-3/table",
			{ name: "claude-opus-5-5", provider: "anthropic" },
			600,
		]);
		expect([agent.agent_result.n_input_tokens, agent.agent_result.n_cache_tokens, agent.agent_result.n_output_tokens]).toEqual([902 + 2134 + 10, 2134, 143]);
		expect(json(join(fixture.job, "human", "config.json")).environment).toEqual({ kwargs: expect.objectContaining({ note: HUMAN_ENVIRONMENT }) });
		const stats = json(join(fixture.job, "result.json")).stats;
		expect([
			stats.n_completed_trials,
			stats.n_errored_trials,
			stats.evals["programming__claude-opus-5-5__early_game"].metrics,
			stats.evals["programming__claude-opus-5-5__early_game"].reward_stats,
		]).toEqual([4, 2, [{ mean: 1 / 3 }], { done: { "1.0": ["agent"] } }]);
	}));

test("a run whose client options changed is an errored trial of its own kind naming the settings", () =>
	withFixture(async (fixture) => {
		rewrite(fixture, { runId: "agent", task: "table", doneS: 120, capS: 600, status: "options-changed", sections: { validity: { client_options_changed: ["guiScale", "key_key.use"] } } });
		await exportRuns(fixture);
		expect(existsSync(join(fixture.job, "agent", "verifier", "reward.json"))).toBe(false);
		const info = json(join(fixture.job, "agent", "result.json")).exception_info;
		expect([info.exception_type, info.exception_message]).toEqual(["ClientOptionsChanged", "client options changed from the template or from before the run: guiScale, key_key.use"]);
	}));

test("each invalid status is an errored trial of its own Harbor exception type", () =>
	withFixture(async (fixture) => {
		const statuses = { "rate-limited": "ApiRateLimitError", "telemetry-lost": "TelemetryLost", "off-world": "OffTaskWorld", unavailable: "AgentUnavailable", "no-play": "AgentUnavailable" };

		for (const status of Object.keys(statuses)) {
			rewrite(fixture, { runId: "agent", task: "table", doneS: 120, capS: 600, status });
			await exportRuns(fixture, false, join(fixture.root, "jobs", status));
		}

		expect(Object.fromEntries(Object.keys(statuses).map((status) => [status, json(join(fixture.root, "jobs", status, "agent", "result.json")).exception_info.exception_type]))).toEqual(statuses);
	}));

test("a run named twice, as overlapping globs do, is one trial and leaves the job as naming it once", () =>
	withFixture(async (fixture) => {
		await exportRuns(fixture);
		const once = tree(fixture.job);
		const agent = join(fixture.root, "runs", "agent");

		const skipped = await Effect.runPromise(
			exportJob([...fixture.runs, `${agent}/`, join(fixture.root, "runs", ".", "agent")], fixture.job, false, fixture.checkout, {}).pipe(Effect.provide(BunServices.layer)),
		);

		expect([[...skipped.keys()].map((runDir) => relative(fixture.root, runDir)), tree(fixture.job)]).toEqual([["runs/unrecorded"], once]);
	}));

test("the agent's own logs are copied, scrubbed, only when asked", () =>
	withFixture(async (fixture) => {
		await exportRuns(fixture);
		expect(readdirSync(join(fixture.job, "agent", "agent"))).toEqual([]);
		await exportRuns(fixture, true);
		expect(readFileSync(join(fixture.job, "agent", "agent", "trace.jsonl"), "utf8")).toBe('{"run": "agent", "note": "x.ts on <address>"}\n');
	}));

test("exporting again replaces the job, so a run now rate-limited keeps no reward, and other directories are refused", () =>
	withFixture(async (fixture) => {
		await exportRuns(fixture);
		const first = tree(fixture.job);
		await exportRuns(fixture);
		expect(tree(fixture.job)).toEqual(first);
		rewrite(fixture, { runId: "agent", task: "table", doneS: 120, capS: 600, status: "rate-limited" });
		await exportRuns(fixture);
		expect(existsSync(join(fixture.job, "agent", "verifier", "reward.json"))).toBe(false);
		const refused = await Effect.runPromise(exportJob(fixture.runs, join(fixture.root, "runs"), false, fixture.checkout, {}).pipe(Effect.flip, Effect.provide(BunServices.layer)));
		expect(refused).toBeInstanceOf(JobDirectoryTaken);
		expect(existsSync(join(fixture.root, "runs", "agent", "run.json"))).toBe(true);
	}));

test("the job names no host, address, user or absolute path, and free text shows only its reduced form", () =>
	withFixture(async (fixture) => {
		rewrite(fixture, {
			runId: "agent",
			task: "table",
			doneS: 120,
			capS: 600,
			label: "secret-build-host",
			sections: {
				agent: { args: ["--label", "secret-build-host", "--disable-tool", "say", "--model", "fd7a:115c:a1e0::42"] },
				trial: { run_id: "agent-secret-build-host" },
				verifier: { milestones: { "secret-build-host": 1 } },
			},
		});
		rewrite(fixture, {
			runId: "failed",
			task: "table",
			capS: 600,
			failure: { type: "RunFailed", message: `refused by ${hostname()} at fd7a:115c:a1e0::42 and 10.0.0.7 in ${homedir()}/x for someone` },
		});
		await exportRuns(fixture);
		const written = Object.values(tree(fixture.job)).join("\n");

		for (const secret of ["secret-build-host", "fd7a:115c:a1e0::42", "10.0.0.7", homedir(), fixture.root, "client-box"]) expect(written).not.toContain(secret);
		const agent = json(join(fixture.job, "agent-label-dc2535e1", "config.json")).agent.kwargs;
		expect([agent.label, agent.args]).toEqual(["label-dc2535e1", ["--disable-tool", "say"]]);
		await exportRuns(fixture, true);
		expect(json(join(fixture.job, "failed", "result.json")).exception_info.exception_message).toBe("refused by <host> at <address> and <address> in x for someone");
	}));

test("scrub cuts paths, addresses and named hosts, and leaves loopback and words that only contain a name", () => {
	const scrub = scrubber(["srv", "client-box"]);
	expect(scrub("srv at 192.168.1.4 and 127.0.0.1, fe80::1 and ::, box.local, /tmp/a/b/ and srvx or my-srv-box")).toBe(
		"<host> at <address> and 127.0.0.1, <address> and <address>, <host>, b and srvx or my-srv-box",
	);
});

test.skipIf(HARBOR_PYTHON === undefined)(
	"Harbor's own models load the job and its viewer reads every trial",
	() =>
		withFixture(async (fixture) => {
			const exported = Bun.spawnSync(["bun", CLI, "export-harbor", ...fixture.runs, "--out", fixture.job]);
			expect(exported.exitCode).toBe(0);
			const checked = Bun.spawnSync(["bun", CLI, "harbor-check", fixture.job, "--python", HARBOR_PYTHON ?? ""]);
			const report = JSON.parse(checked.stdout.toString());
			expect([checked.exitCode, report.trials, report.errored, report.problems]).toEqual([0, 4, 2, []]);
		}),
	120_000,
);
