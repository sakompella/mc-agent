import { expect, test } from "bun:test";
import { Effect } from "effect";
import { drawRandom } from "../src/draw-random.ts";
import { drawRandomForRevision, lastPythonRevision } from "../src/draw-revision.ts";

test("Python revisions are refused with their task and revision", async () => {
  for (const task of Object.keys(lastPythonRevision)) {
    // SAFETY: Object.keys returns only this table's own task names.
    const name = task as keyof typeof lastPythonRevision;

    for (let revision = 0; revision <= lastPythonRevision[name]; revision++) {
      const error = await Effect.runPromise(Effect.flip(drawRandomForRevision(name, 7, revision)));
      expect(error._tag).toBe("RevisionDrawnByPython");
      expect(error.task).toBe(name);
      expect(error.revision).toBe(revision);
    }

    const random = await Effect.runPromise(drawRandomForRevision(name, 7, lastPythonRevision[name] + 1));
    expect(random.next()).toBe(drawRandom(name, 7).next());
  }
});
