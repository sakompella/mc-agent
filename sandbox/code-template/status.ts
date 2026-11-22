// Prints the open screen, the HUD and where the camera points, and on an open menu every stack it shows. It needs no control.
import { mcsdk } from "mcsdk";

const seen = await mcsdk.core.observe();

if (seen.isErr()) throw new Error(`observe: ${seen.error.kind}`);

const { screen, hud, camera, slots, carried } = seen.value;

console.log(JSON.stringify({ screen, hud, camera }));

for (const { group, index, item } of slots) if (item !== undefined) console.log(`${group} ${index}: ${item.count} ${item.name}`);

if (carried !== undefined) console.log(`carried: ${carried.count} ${carried.name}`);
