import { afterEach, expect, test } from "bun:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Harness } from "../src/sim/harness.ts";
import { captureMainRequests } from "./request-bodies.ts";

const open: Harness[] = [];

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

/** The requests the mind is sent in the seconds after a boot in which its first answer is a `reconsider` call and every later one is plain text. */
async function requestsAfterReconsider(reconsiderEndsTurn: boolean): Promise<number> {
	const h = await Harness.create({ reconsiderEndsTurn });
	open.push(h);
	const calls = captureMainRequests(h);

	const idle = async () => {
		h.faux.appendResponses([idle]);

		return fauxAssistantMessage(fauxText("Nothing to do."));
	};

	h.faux.setResponses([fauxAssistantMessage([fauxToolCall("reconsider", { seconds: 60 })], { stopReason: "toolUse" }), idle]);
	await h.start();
	await h.run(5000, 50);
	expect(h.errors).toEqual([]);

	return calls.length;
}

test("with the switch on a reconsider call ends the mind's turn, and with it off the turn goes on to another request", async () => {
	expect(await requestsAfterReconsider(false)).toBe(2);
	expect(await requestsAfterReconsider(true)).toBe(1);
}, 30_000);
