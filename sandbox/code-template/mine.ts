// Mines the block under the crosshair with mcsdk.bot.mine, then prints what ended the step, what changed on screen and the state after it. It takes control.
// bun run code/mine.ts [MAX_MS]
import { mcsdk } from "mcsdk";

const maxMs = Number(process.argv[2] ?? 10_000);

await mcsdk.core.takeControl();

const stepped = await mcsdk.bot.mine({ maxMs });

if (stepped.isErr()) throw new Error(`mine: ${stepped.error.kind}: ${stepped.error.message}`);

console.log(`applied ${stepped.value.command}, ended ${stepped.value.ended}`);

const after = await stepped.value.after;

if (after.isErr()) throw new Error(`after: ${after.error.kind}`);

const { endedBy, changed, state } = after.value;

console.log(`endedBy ${endedBy}`);

console.log(`changed ${JSON.stringify(changed)}`);

console.log(`state ${JSON.stringify({ hud: state.hud, hotbar: state.hotbar, crosshair: state.crosshair })}`);
