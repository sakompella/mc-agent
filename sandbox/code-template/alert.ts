// Tells the main conversation when an event of the named kinds happens, one line each. Runs until killed: bash with async: true, `bun run code/alert.ts damage chat death screen.changed`.
import { mcsdk } from "mcsdk";

const kinds = ["damage", "chat", "death", "screen.changed", "hud.changed", "control.granted", "control.lost"] as const;

const named = process.argv.slice(2).filter((arg) => kinds.some((kind) => kind === arg));

if (named.length === 0 || named.length !== process.argv.length - 2) throw new Error(`usage: alert.ts KIND... where KIND is one of ${kinds.join(" ")}`);

const watching = mcsdk.core.events.on(
	kinds.filter((kind) => named.includes(kind)),
	async (event) => {
		const at = event.time.slice(11, 19);

		const text =
			event.kind === "damage"
				? `damage: health ${event.from} -> ${event.to} at ${at} UTC`
				: event.kind === "chat"
					? `chat: ${event.sender ?? "system"}: ${event.text} at ${at} UTC`
					: event.kind === "screen.changed"
						? `screen.changed: ${event.screen?.kind ?? "unknown"} at ${at} UTC`
						: `${event.kind} at ${at} UTC`;

		const noted = await mcsdk.core.notify(text);

		console.log(noted.isOk() ? text : `${text}, not noted: ${noted.error.kind}`);
	},
);

console.log(`alerting on ${named.join(", ")}`);

const ended = await watching.ended;

console.log(ended.isOk() ? "stopped" : `stopped: ${ended.error.kind}`);
