// Holds a button or the move keys until health falls, air falls, another screen opens or MS pass, then ends the hold and prints which came first and the hold's moved. It takes control.
// bun run code/hold-until.ts attack 10000 | use 5000 | move forward 5000 | move back left 3000
import { mcsdk } from "mcsdk";

const { core } = mcsdk;

const [what, ...words] = process.argv.slice(2);

const durationMs = Number(words.pop());

if ((what !== "attack" && what !== "use" && what !== "move") || !Number.isInteger(durationMs)) throw new Error("usage: hold-until.ts attack|use MS | move [forward|back] [left|right] MS");

const FULL_AIR = 10;

const start = await core.observe();

if (start.isErr()) throw new Error(`observe: ${start.error.kind}`);

let air = start.value.hud?.air ?? FULL_AIR;

let reason = "time";

const until = core.events.on(["damage", "hud.changed", "screen.changed"], async (event) => {
	if (event.kind === "hud.changed") {
		const now = event.hud?.air ?? FULL_AIR;
		const fell = now < air;

		air = now;

		if (!fell) return;
		reason = `air ${now}`;
	} else {
		reason = event.kind === "damage" ? `damage ${event.from} -> ${event.to}` : `screen ${event.screen?.kind ?? "unknown"}`;
	}

	until.stop();
	await core.stop();
});

await core.takeControl();

const held =
	what === "move"
		? await core.move({ forward: words.includes("forward") ? 1 : words.includes("back") ? -1 : 0, strafe: words.includes("right") ? 1 : words.includes("left") ? -1 : 0, durationMs })
		: await core.interact({ hold: what, durationMs });

until.stop();

const settled = held.isOk() ? await held.value.settled : null;

console.log(held.isOk() ? `${reason}; moved ${JSON.stringify(settled?.isOk() === true ? (settled.value.moved ?? null) : null)}` : `${what}: ${held.error.kind}`);
