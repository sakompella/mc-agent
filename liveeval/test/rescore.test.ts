import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { rescoreRun } from "../src/rescore.ts";
import { agentManifest, runRecord, temporary, writeRun } from "./fixtures.ts";

const [root, remove] = temporary();

afterAll(remove);

const START = Date.parse("2026-11-21T12:00:00.000Z");

const iso = (s: number): string => new Date(START + s * 1000).toISOString();

const move = (s: number) => ({ run: "r", execution: "x", span: `m${s}`, parent: null, kind: "game-action", name: "move", start: iso(s), end: iso(s), status: "ok", attrs: {} });

/** A run's record in `logs/runs/ID`, and its agent's manifest (`outcome` over the fixture's), trace and pause lines in `logs/programming-runs/ID`. */
const recorded = (id: string, record: Parameters<typeof runRecord>[0], agent: { readonly outcome: object; readonly pauses?: ReadonlyArray<object> }): string => {
	const runDir = writeRun(join(root, "logs", "runs"), id, runRecord(record));
	const agentDir = join(root, "logs", "programming-runs", id);

	mkdirSync(join(agentDir, "records"), { recursive: true });
	mkdirSync(join(agentDir, "control"), { recursive: true });
	writeFileSync(join(agentDir, "records", "manifest.json"), JSON.stringify({ ...agentManifest, startedAt: iso(0), endedAt: iso(900), outcome: agent.outcome }));
	writeFileSync(join(agentDir, "control", "trace.jsonl"), [move(5), move(20)].map((line) => `${JSON.stringify(line)}\n`).join(""));
	writeFileSync(join(agentDir, "records", "rate-limits.jsonl"), (agent.pauses ?? []).map((line) => `${JSON.stringify(line)}\n`).join(""));

	return runDir;
};

const rescored = (runDir: string) => Effect.runPromise(rescoreRun(runDir).pipe(Effect.provide(BunServices.layer)));

test("a run that failed after play because its manifest was misread is scored again from the score it wrote when play ended, and without that score says it is lost (#258)", async () => {
	const failure = { type: "RunFailed", message: "agent exit 0 without an outcome in /elsewhere/records/manifest.json" };
	const runDir = recorded("run-258", { runId: "run-258", family: "bench", task: "T13", failure }, { outcome: { ended: "finished", idleS: 0, quietS: 0, lastTurnS: 880, nudges: 0 } });

	writeFileSync(join(runDir, "verifier.json"), JSON.stringify({ rewards: { done: 1, iron_ingots: 3 }, end: "time", done: true, time_to_done_s: 610.2, run_s: 900, milestones: {}, deaths: 2 }));
	const { row, record } = await rescored(runDir);

	expect(row.changed).toEqual(["outcome", "status", "failure", "done", "rewards"]);
	expect(row.after).toEqual({ outcome: "scored", status: "ok", failure: null, done: true, rewards: { done: 1, iron_ingots: 3 } });
	expect(record.outcome === "scored" && record.validity.agent_outcome).toBe("finished");

	rmSync(join(runDir, "verifier.json"));
	expect((await rescored(runDir)).row.after.failure).toStartWith("ScoreNotRecorded: the agent's records read now (outcome finished)");
});

test("a team player whose run failed after play reads the server telemetry of the team run its recovered score names", async () => {
	const failure = { type: "RunFailed", message: "agent exit 0 without an outcome in /elsewhere/records/manifest.json" };
	const runDir = recorded("member-258", { runId: "member-258", family: "bench", task: "T13", failure }, { outcome: { ended: "finished", idleS: 0, quietS: 0, lastTurnS: 880, nudges: 0 } });
	const teamDir = join(root, "logs", "runs", "team-258");

	mkdirSync(teamDir, { recursive: true });
	writeFileSync(join(teamDir, "server.jsonl"), `${JSON.stringify({ tick: 1, type: "tick", ms: 0, player: "lamo", world: "world" })}\n`);
	writeFileSync(
		join(runDir, "verifier.json"),
		JSON.stringify({ rewards: { done: 1 }, end: "time", done: true, time_to_done_s: 610.2, run_s: 900, milestones: {}, deaths: 0, bench: { team_run: "team-258" } }),
	);

	expect((await rescored(runDir)).row.after.status).toBe("off-world");
});

test("a run that failed on its cleanup after the server's telemetry lost events is scored again as telemetry-lost, alone or in a team (#329)", async () => {
	const failure = { type: "PartialCleanup", message: "Partial cleanup: arena: not loaded" };
	const verifier = { rewards: { done: 1 }, end: "time", done: true, time_to_done_s: 610.2, run_s: 900, milestones: {}, deaths: 0 };
	const lossy = { status: "lossy", dropped: 3, io_errors: 0 };
	const alone = recorded("cleanup-alone", { runId: "cleanup-alone", family: "bench", task: "T13", failure }, { outcome: { ended: "finished" } });
	const member = recorded("cleanup-member", { runId: "cleanup-member", family: "bench", task: "T13", failure }, { outcome: { ended: "finished" } });
	const teamDir = join(root, "logs", "runs", "cleanup-team");

	mkdirSync(teamDir, { recursive: true });
	writeFileSync(join(alone, "verifier.json"), JSON.stringify(verifier));
	writeFileSync(join(member, "verifier.json"), JSON.stringify({ ...verifier, bench: { team_run: "cleanup-team" } }));

	for (const dir of [alone, teamDir]) writeFileSync(join(dir, "server-recording.json"), JSON.stringify(lossy));

	for (const dir of [alone, member]) {
		const { row, record } = await rescored(dir);

		expect(row.after.status).toBe("telemetry-lost");
		expect(record).toMatchObject({ recordings: { server: lossy } });
	}
});

test("a team player that spent its run in a rate-limit cooldown, scored ok when recorded, is unavailable now (#5)", async () => {
	const pauses = [32, 64, 128, 256, 512].map((wait, index) => ({ t: iso(10 + index * 160), kind: "rate-limit-wait", service: "main", status: 429, wait_ms: wait * 1000, retry_after_ms: null }));

	const runDir = recorded(
		"team-player",
		{ runId: "team-player", family: "bench", task: "T13", sections: { verifier: { bench: { team_run: "team" } } } },
		{ outcome: { ended: "finished" }, pauses: [...pauses, { t: iso(880), kind: "rate-limit-resume", paused_ms: 870_000 }] },
	);

	const { row } = await rescored(runDir);

	expect(row.team).toBe(true);
	expect([row.before.status, row.after.status]).toEqual(["ok", "unavailable"]);
	expect(row.availability).toMatchObject({ out_s: { rate_limit: 870 }, available_share: 0.033 });
});
