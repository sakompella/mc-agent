import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { stateText } from "../src/policy/decider.ts";
import { controlContext } from "../src/policy/classifier.ts";
import { Harness } from "../src/sim/harness.ts";

const open: Harness[] = [];

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

/** What a model reads in a request: every user message and tool result, text as is and each picture by its digest. */
function seen(request: readonly Message[]): string[] {
	return request.flatMap((m) => {
		if (m.role === "assistant") return [];

		if (!Array.isArray(m.content)) return [m.content];

		return m.content.map((b) => (b.type === "text" ? b.text : `[picture ${createHash("sha256").update(b.data).digest("hex").slice(0, 16)}]`));
	});
}

test("a fixed simulated run asks the main model and the movement controller exactly this", async () => {
	const h = await Harness.create();
	open.push(h);
	await h.start();
	await h.run(30_000);
	const movement = h.movement.packets.map((packet) => stateText(controlContext(packet, new Uint8Array()).state));
	expect({ main: h.agent.requests.map(seen), movement }).toMatchSnapshot();
});
