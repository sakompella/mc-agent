// Walks forward until health drops, another screen opens or SECONDS pass (default 10, at most 30), then prints which came first and how far the player moved. It takes control.
import { mcsdk } from "mcsdk";

const { core } = mcsdk;

const seconds = Math.min(30, Number(process.argv[2] ?? "10"));

let reason = "time";

const until = core.events.on(["damage", "screen.changed"], async (event) => {
	reason = event.kind === "damage" ? `damage ${event.from} -> ${event.to}` : `screen ${event.screen?.kind ?? "unknown"}`;
	until.stop();
	await core.stop();
});

await core.takeControl();

const walked = await core.move({ forward: 1, strafe: 0, durationMs: seconds * 1000 });

until.stop();

const settled = walked.isOk() ? await walked.value.settled : null;

console.log(walked.isOk() ? `${reason}; moved ${JSON.stringify(settled?.isOk() === true ? (settled.value.moved ?? null) : null)}` : `move: ${walked.error.kind}`);
