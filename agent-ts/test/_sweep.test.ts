
import { test } from "bun:test";
import { degrees } from "../src/domain.ts";
import { text } from "../src/ids.ts";
import type { MovementScript } from "../src/policy/scripted.ts";
import { Harness } from "../src/sim/harness.ts";
const turning: MovementScript = (_p, call) => ({ kind: "act", proposal: { intent: { kind: "look", yaw: degrees(call % 2 === 0 ? 15 : -15), pitch: degrees(0), overMs: 0 }, stopWhen: [], reason: text("turn", 20) }, confidence: null, usage: null });
test("sweep", async () => {
	for (const tickMs of [50, 100, 200, 400]) for (const lat of [50, 100, 300, 450, 600]) for (const extra of [0, 60]) {
		const waiting: string[] = [];
		let h: Harness | null = null;
		const x = await Harness.create({ sim: { tickMs, transportMs: 4 + extra }, movementScript: turning, movementLatencyMs: () => { const k = h?.runtime.controller.state.control.action?.kind; if (k === "proposed" || k === "admitted") waiting.push(k); return lat; } });
		h = x; await x.start(); await x.run(20_000);
		console.log(tickMs, lat, extra, "calls", x.movement.calls, "waiting", waiting.length, "refusals", x.refusals.filter((r) => r.reason === "intervening-input").length);
		await x.finish();
	}
}, 120000);
