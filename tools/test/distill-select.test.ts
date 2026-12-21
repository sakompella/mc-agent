import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leftOut, readRun } from "../src/distill/select.ts";

type Verifier = { readonly done: boolean; readonly milestones?: Readonly<Record<string, number>>; readonly bench?: Readonly<Record<string, number | string | null>> };

/** A scored, valid run record of `task` played by Sonnet, with `verifier`, its trace under `../../programming-runs/<id>`. */
const record = (task: string, verifier: Verifier) => ({
	outcome: "scored",
	task: { id: task, objective: "Answer the player's question.", cap_s: 90 },
	agent: { models: { main: "anthropic/claude-sonnet-5-5" }, run_dir: "/elsewhere/programming-runs/run" },
	files: { trace: "../../programming-runs/run/control/trace.jsonl" },
	validity: { status: "ok" },
	verifier,
});

/** `run` in `logs/runs/run` of a temporary tree, with `server` as the server telemetry of its team run `logs/runs/team` beside it. */
const withRun = (run: ReturnType<typeof record>, check: (dir: string, root: string) => void, server: readonly object[] = []): void => {
	const root = mkdtempSync(join(tmpdir(), "distill-select-"));
	const dir = join(root, "logs", "runs", "run");

	try {
		mkdirSync(dir, { recursive: true });
		mkdirSync(join(root, "logs", "runs", "team"));
		writeFileSync(join(dir, "run.json"), JSON.stringify(run));
		writeFileSync(join(root, "logs", "runs", "team", "server.jsonl"), server.map((event) => JSON.stringify({ tick: 0, ...event })).join("\n"));
		check(dir, root);
	} finally {
		rmSync(root, { recursive: true });
	}
};

test("a micro-skill run counts only when done: a wrong answer reaches two milestones and is left out, while a long task's milestone still counts", () => {
	const wrong = { done: false, milestones: { pen_approached: 3, answered: 9 }, bench: { milestones_reached: 2, milestones_total: 3, said: "there are 5 cows" } };
	const right = { ...wrong, done: true, milestones: { ...wrong.milestones, answered_right: 9 } };
	const iron = { done: false, milestones: { stone_age: 300 }, bench: { iron_ingots_held: 0 } };

	const verdicts = [record("bench/M4", wrong), record("bench/M4", right), record("bench/T13", iron)].map((run) => {
		let verdict: string | undefined;

		withRun(run, (dir) => {
			const read = readRun(dir);

			verdict = read === undefined ? "unread" : leftOut(read, "sonnet");
		});

		return verdict;
	});

	expect(verdicts).toEqual(["not done", undefined, undefined]);
});

test("the agent directory resolves from the record's trace path, so a record copied off its host still finds its records", () => {
	withRun(record("bench/M4", { done: true }), (dir, root) => expect(readRun(dir)?.agentDir).toBe(join(root, "logs", "programming-runs", "run")));
});

test("a team player's answer is checked in its team run's telemetry, and only its own words count", () => {
	const asked = { ms: 1, player: "tb_helper", type: "chat", message: "how many cows are in the pen?" };
	const answer = (player: string, message: string, ms: number) => ({ ms, player, type: "chat", message });
	const member = { ...record("bench/M4", { done: false, bench: { answer: 3, team_run: "team" } }), trial: { player: "lamo" } };

	const checked = (server: readonly object[]) => {
		let found: unknown;

		withRun(member, (dir) => (found = readRun(dir)?.checked), server);

		return found;
	};

	expect(checked([asked, answer("lamo", "3", 2)])).toEqual({ check: "answer", done: true });
	expect(checked([asked, answer("teammate", "3", 2), answer("lamo", "4", 3)])).toEqual({ check: "answer", done: false });
});

test("a run's episode is its team run, else its first segment, else the run itself", () => {
	const episodes = [
		record("bench/T13", { done: true, bench: { team_run: "team" } }),
		{ ...record("bench/T13", { done: true }), segment: { index: 1, first: "first", previous: "first" } },
		record("bench/T13", { done: true }),
	].map((run) => {
		let episode: string | undefined;

		withRun(run, (dir) => (episode = readRun(dir)?.episode));

		return episode;
	});

	expect(episodes).toEqual(["team", "first", "run"]);
});

test("the main model is the model of the alias the run's description names as main, not always the alias main's", () => {
	const sample = record("bench/T8", { done: true });
	const chosen = { ...sample, description: { agent: { main_model: "student" } }, agent: { ...sample.agent, models: { ...sample.agent.models, student: "local/inkling" } } };

	withRun(chosen, (dir) => {
		const run = readRun(dir);

		if (run === undefined) throw new Error("no run read");

		expect(run.mainModel).toBe("local/inkling");
		expect(leftOut(run, "sonnet")).toBe("main model local/inkling");
	});
});

test("a bench M3 run is judged by its milestones, never passed by the free play dig check its telemetry would meet", () => {
	const objective = "Dig straight down 3 blocks where you stand, then pillar back up to the surface.";

	const events = [
		{ type: "tick", y: 64 },
		{ type: "tick", y: 61 },
		{ type: "block_place", block: "DIRT" },
		{ type: "tick", y: 64 },
	].map((event, tick) => JSON.stringify({ ...event, player: "lamo", tick, ms: tick * 50 }));

	const verdicts = ["bench/M3", "free/T3"].map((id) => {
		const sample = record(id, id === "bench/M3" ? { done: false, milestones: { depth_3: 1 }, bench: { milestones_reached: 1, milestones_total: 5 } } : { done: false });
		const played = { ...sample, task: { ...sample.task, objective }, trial: { player: "lamo" } };
		let verdict: string | undefined;

		withRun(played, (dir) => {
			writeFileSync(join(dir, "server.jsonl"), events.join("\n"));
			const run = readRun(dir);

			verdict = run === undefined ? "unread" : leftOut(run, "sonnet");
		});

		return verdict;
	});

	expect(verdicts).toEqual(["not done", undefined]);
});
