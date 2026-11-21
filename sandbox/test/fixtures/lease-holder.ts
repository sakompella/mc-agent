import { systemClock } from "../../src/bridge/clock.ts";
import { BridgePort } from "../../src/bridge/bridge-port.ts";
import { bridgeInstant, commandId, sessionId } from "../../src/bridge/ids.ts";

/** Takes control of the bridge at argv[2], holds forward for five seconds and prints `held`. With `exit` it then returns without closing the port; otherwise it waits to be killed. */
const port = new BridgePort({ baseUrl: process.argv[2] ?? "", token: "test-token", clock: systemClock });

const session = (await port.acquire(sessionId("holder"))).unwrap();

const now = (await port.time()).unwrap();

const held = await port.submit({
	session: session.id,
	generation: session.generation,
	sequence: 1,
	commandId: commandId("hold"),
	sourceFrame: { boot: session.boot, seq: 1 },
	deadline: bridgeInstant(now + 5000),
	input: { kind: "hold", keys: ["forward"] },
});

if (held.unwrap().result !== "admitted") throw new Error("hold not admitted");

console.log("held");

if (process.argv[3] !== "exit") await new Promise(() => undefined);
