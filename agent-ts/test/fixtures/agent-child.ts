import { appendFileSync } from "node:fs";
import { liveActions } from "../../../sandbox/src/bridge/domain.ts";
import { Harness } from "../../src/sim/harness.ts";

/**
 * A whole simulated agent in its own process, on a sqlite file. `first` runs until an input is live and then waits to be killed.
 * `second` opens the same file with a fresh bridge, as after a crash, and plays on for a while.
 */
const [mode, store, progress] = process.argv.slice(2);

if (mode === undefined || store === undefined || progress === undefined) throw new Error("usage: agent-child.ts <first|second> <store file> <progress file>");

const say = (line: string) => appendFileSync(progress, `${line}\n`);

const h = await Harness.create({ file: store, ignoreMessagesWith: "KEEP", compaction: { contextWindow: 16_000, softFraction: 0.5, reserveTokens: 1500, keepRecentTokens: 1200, backgroundTokens: 0, minIntervalMs: 60_000, keepImages: 3 } });

await h.start();

if (mode === "first") {
	await h.run(5000);
	await h.player("KEEP the chest labelled WOOD, and tell me when it is full");
	await h.run(4000);

	for (let i = 0; i < 400; i++) {
		if (liveActions(h.runtime.state.control).length > 0 && h.runtime.state.notes.text !== null) break;
		await h.run(50, 50);
	}

	say(`READY ${h.runtime.state.cursor}`);
	setInterval(() => undefined, 1000);
} else {
	await h.run(120_000);
	say(`DONE ${JSON.stringify({ cursor: h.runtime.state.cursor, claims: h.claims.length, wood: h.world.wood })}`);
	await h.finish();
}
