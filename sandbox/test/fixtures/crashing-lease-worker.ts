import type { FromWorker, ToWorker } from "../../src/bridge/lease-thread.ts";
import { bootId, controlSessionId } from "../../src/bridge/ids.ts";

declare const self: Worker;

/** A lease worker that acquires a session, then fails at its first renewal. */
self.onmessage = (event: MessageEvent<ToWorker>) => {
	if (event.data.kind !== "acquire") return;
	const session = { id: controlSessionId("crashing"), generation: 1, boot: bootId("boot") };
	const acquired: FromWorker = { kind: "acquired", id: event.data.id, result: { ok: true, acquisition: { session, offset: 0 } } };
	self.postMessage(acquired);

	setTimeout(() => {
		throw new Error("renewal crashed");
	}, 50);
};
