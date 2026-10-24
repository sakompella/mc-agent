import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialSession, replay } from "../src/reduce.ts";
import { checkBridgeLog } from "../../sandbox/test/sim/game-sim.ts";
import { Harness, SESSION_ID, SIM_PROFILE } from "../src/sim/harness.ts";
import { findEvaluatorLeaks } from "./leaks.ts";
import { pictures, summariesIn } from "./support.ts";

const MIN = 60_000;

/** Two windows that failed before the scripted agent read every unanswered event; the compaction points, and so the event batches, differ in each. */
const WINDOWS = [15_500, 16_500];

const compactionFor = (contextWindow: number) => ({ contextWindow, softFraction: 0.5, reserveTokens: 1500, keepRecentTokens: 1200, backgroundTokens: 0, minIntervalMs: 2 * MIN, keepImages: 3 });

const CANARIES = ["forest", "4242001", "world-digest-canary", "123.5", "-77.25"];

async function until(h: Harness, atMs: number): Promise<void> {
	if (atMs > h.clock.now()) await h.run(atMs - h.clock.now());
}

describe("a synthetic hour", () => {
	test.each(WINDOWS)(
		"the agent keeps playing through two requests, a stall, lost commands and two deaths, and every gate holds (context window %d)",
		async (contextWindow) => {
			const SMALL = compactionFor(contextWindow);
			const dir = mkdtempSync(join(tmpdir(), "agent-hour-"));
			const file = join(dir, "agent.sqlite");

			const h = await Harness.create({
				file,
				world: [
					{ at: 20 * MIN, kind: "owner-appears" },
					{ at: 25 * MIN, kind: "owner-leaves" },
					{ at: 40 * MIN, kind: "die" },
					{ at: 52 * MIN, kind: "die" },
				],
				compaction: SMALL,
				reduce: { reminderEvery: 20 },
				inventoryEvery: 3,
				frameLimits: { ring: 200, pinned: 400, maxBytes: 4 * 1024 * 1024 },
				canaries: CANARIES,
			});

			await h.start();

			await until(h, 5 * MIN);
			await until(h, 10 * MIN);
			h.sim.faults.stallMode = "503";
			h.sim.faults.stallFramesUntil = h.clock.now() + 5000;
			await until(h, 15 * MIN);
			h.sim.faults.dropSubmits = 2;
			await until(h, 18 * MIN);
			h.sim.faults.loseResponses = 1;
			await until(h, 20 * MIN + 10_000);
			await h.player("please follow me for a bit");
			await until(h, 24 * MIN + 30_000);
			await h.player("that's enough, stop following");
			await until(h, 60 * MIN);

			const state = h.runtime.state;
			const journal = await h.runtime.controller.journal();
			const requests = h.agent.requests;

			// scheduling continued after completion and after each death
			const deaths = journal.filter((e) => e.kind === "visual" && e.signal.kind === "death");
			expect(deaths).toHaveLength(2);
			expect(h.world.deaths).toHaveLength(2);
			const afterLastDeath = h.claims.length;
			expect(afterLastDeath).toBeGreaterThan(10);

			for (const death of deaths) {
				expect(journal.some((e) => e.id > death.id && e.kind === "say" && e.claim)).toBe(true);
				expect(journal.some((e) => e.id > death.id && e.kind === "instruction" && e.instruction !== null)).toBe(true);
			}

			expect(state.mode).toBe("playing");
			expect(h.said.some((s) => s.includes("On my way"))).toBe(true);
			expect(h.world.wood).toBeGreaterThan(2);

			// no revoked or expired input was ever applied; no key outlived its deadline
			expect(checkBridgeLog(h.sim, 120)).toEqual([]);
			expect(h.sim.applied.length).toBeGreaterThan(500);

			// uncertain outcomes are explicit: every action ends in a terminal event, and the lost answers show up as such or as one applied input
			const started = new Set(journal.flatMap((e) => (e.kind === "action" && e.state.kind === "running" ? [e.state.action.id] : [])));
			const ended = new Map(journal.flatMap((e) => (e.kind === "action" && e.state.kind === "terminal" ? [[e.state.id, e.state.outcome.kind] as const] : [])));
			const open = [...started].filter((id) => !ended.has(id));
			expect(open.length).toBeLessThanOrEqual(1);

			// the notes stay in view through every compaction, word for word
			expect(state.compactions).toBeGreaterThanOrEqual(3);
			const written = journal.flatMap((e) => (e.kind === "notes" ? [e.text] : []));
			const summaries = summariesIn(requests);
			expect(summaries.length).toBeGreaterThanOrEqual(3);

			for (const summary of summaries) {
				const revision = Number(/Your notes \(revision (\d+)\), unchanged:\n/.exec(summary)?.[1]);
				expect(summary).toContain(`Your notes (revision ${revision}), unchanged:\n${written[revision - 1]}`);
			}

			// the conversation and the pictures stay bounded
			for (const request of requests) expect(pictures(request)).toBeLessThanOrEqual(SMALL.keepImages);
			expect(Math.max(...h.runtime.requestLog.map((r) => r.inputTokens))).toBeLessThan(SMALL.contextWindow);
			expect(JSON.stringify(state).length).toBeLessThan(120_000);
			expect(h.store.stats.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
			expect(h.store.stats.frames).toBeLessThanOrEqual(600);
			await h.runtime.controller.checkpoint();

			// no evaluator field reached a model, the notes or the journal
			expect(findEvaluatorLeaks(JSON.stringify(requests.map((r) => r.slice(1))), CANARIES)).toEqual([]);
			expect(findEvaluatorLeaks(JSON.stringify(journal), CANARIES)).toEqual([]);
			expect(h.errors).toEqual([]);

			// the journal alone rebuilds the state, and the GUI controller never overlapped movement
			const rebuilt = replay(initialSession(SESSION_ID, SIM_PROFILE), journal);
			expect(JSON.stringify(rebuilt)).toBe(JSON.stringify(state));
			let inGui = false;

			for (const e of journal) {
				if (e.kind === "visual" && e.signal.kind === "screen") inGui = e.signal.value !== "game";

				if (inGui && e.kind === "decision-started") expect(e.basis.path).toBe("gui");
			}

			await h.finish();
			const bytes = statSync(file).size;
			expect(bytes).toBeLessThan(60 * 1024 * 1024);
			console.log(`hour: events ${state.cursor}, turns ${state.turns.total}, compactions ${state.compactions}, claims ${h.claims.length}, bridge inputs ${h.sim.applied.length}, db ${(bytes / 1048576).toFixed(1)} MB`);
		},
		180_000,
	);
});
