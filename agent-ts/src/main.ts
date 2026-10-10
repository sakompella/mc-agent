import { parseArgs } from "node:util";
import { Harness } from "./sim/harness.ts";

const USAGE = `usage: bun run src/main.ts --sim [--minutes N] [--store FILE]
The agent in the simulator, with a scripted model, on a virtual clock. It prints what it did.
There is no live mode yet: the live game port (the lamo mod's GamePortV2) comes with stage 3.`;

const { values } = parseArgs({ options: { sim: { type: "boolean", default: false }, minutes: { type: "string", default: "10" }, store: { type: "string" } } });

if (!values.sim) {
	console.error(USAGE);
	process.exit(2);
}

const h = await Harness.create({ ...(values.store === undefined ? {} : { storage: values.store }), world: [{ at: 4 * 60_000, kind: "die" }] });
await h.start();
await h.run(Number(values.minutes) * 60_000);
const { state } = h.runtime;
console.log(`simulated ${values.minutes} minutes: ${state.cursor} events, ${state.turns.total} agent turns, ${state.compactions} compactions, ${h.claims.length} claims, wood ${h.world.wood}`);
await h.finish();
