import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./bridge.ts";
import { sendSteer, steerFileOf } from "./steer.ts";

const STORE_DIR = join(REPO_ROOT, "logs", "agent-ts");
const USAGE = `usage: bun run src/steer-cli.ts "<message>" [store-file]
Sends a message to the newest running episode (or the given store). Start it with "objective:" to replace the objective.`;

const [message, store] = process.argv.slice(2);
if (message === undefined) {
	console.error(USAGE);
	process.exit(2);
}
const newest = () =>
	readdirSync(STORE_DIR)
		.filter((f) => f.endsWith(".sqlite"))
		.map((f) => join(STORE_DIR, f))
		.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
const target = store ?? newest();
if (target === undefined) throw new Error(`no episode in ${STORE_DIR}`);
sendSteer(steerFileOf(target), message);
console.error(`sent to ${steerFileOf(target)}`);
