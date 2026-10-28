// Notes each drop in health to the main conversation, with the time it showed. Run it in the background: bash with async: true, `bun run code/watch-damage.ts`.
import { mcsdk } from "mcsdk";

const watching = mcsdk.core.events.on(["damage"], async ({ from, to, time }) => {
	const text = `health ${from} -> ${to} at ${time.slice(11, 19)} UTC`;
	const noted = await mcsdk.core.notify(text);

	console.log(noted.isOk() ? text : `${text}, not noted: ${noted.error.kind}`);
});

console.log("watching for damage");

const ended = await watching.ended;

console.log(ended.isOk() ? "stopped" : `stopped: ${ended.error.kind}`);
