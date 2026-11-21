import { ModBridge } from "./mod-bridge.ts";

/** A `ModBridge` in a process of its own, so a test can block its own thread without stalling the bridge. It prints its URL, then serves until killed. */
const bridge = new ModBridge(process.argv[2] ?? "test-token");

console.log(bridge.url);
