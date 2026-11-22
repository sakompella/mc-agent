// Opens the inventory, prints every stack in it and closes it. It takes control, so the program that held control loses it.
import { mcsdk } from "mcsdk";

const { core } = mcsdk;

await core.takeControl();

const opened = await core.interact({ key: "inventory" });

if (opened.isErr()) throw new Error(`open: ${opened.error.kind}`);

await mcsdk.waitFor((input) => input.kind === "event" && input.event.kind === "screen.changed" && input.event.screen?.kind === "inventory", { timeoutMs: 2000 });

const seen = await core.observe();

if (seen.isErr()) throw new Error(`observe: ${seen.error.kind}`);

for (const { group, index, item } of seen.value.slots) if (item !== undefined) console.log(`${group} ${index}: ${item.count} ${item.name}`);

await core.interact({ key: "close-screen" });
