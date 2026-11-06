import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { RunRecords } from "../../src/server/run-records.ts";

const FIXTURE = new URL("../../../sandbox/test/fixtures/recorded-run", import.meta.url).pathname;

const FIRST = "live-161-c";

const SECOND = `${FIRST}-c1`;

/** Two copies of the recorded run, the second the first's continuation by its evaluator record. */
const roots = () => {
	const work = mkdtempSync(join(tmpdir(), "viewer-segments-test-"));
	const runs = join(work, "programming-runs");
	const evals = join(work, "runs");

	for (const id of [FIRST, SECOND]) {
		cpSync(FIXTURE, join(runs, id), { recursive: true });
		mkdirSync(join(evals, id), { recursive: true });
	}

	writeFileSync(join(evals, SECOND, "run.json"), JSON.stringify({ outcome: "scored", segment: { index: 1, first: FIRST, previous: FIRST } }));

	return { runs, evals };
};

const records = <A>(use: (records: RunRecords["Service"]) => Effect.Effect<A, unknown>) => Effect.runPromise(RunRecords.use(use).pipe(Effect.provide(RunRecords.layer(roots()))));

test("a continued run's summary and page carry its segment, and the run before it points to the next", async () => {
	const [list, first, second] = await records((all) => Effect.all([all.list, all.read(FIRST), all.read(SECOND)]));

	expect(list.find((run) => run.id === SECOND)?.segment).toEqual({ index: 1, first: FIRST, previous: FIRST });
	expect(list.find((run) => run.id === FIRST)?.segment).toBeNull();
	expect(first).toMatchObject({ segment: null, nextSegment: SECOND });
	expect(second).toMatchObject({ segment: { index: 1, first: FIRST, previous: FIRST }, nextSegment: null });
});
