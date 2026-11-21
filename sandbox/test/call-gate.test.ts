import { expect, test } from "bun:test";
import { openCallGate } from "../src/call-gate.ts";

const settles = (promise: Promise<unknown>): Promise<boolean> => Promise.race([promise.then((): boolean => true), Bun.sleep(30).then((): boolean => false)]);

test("a summary request starts only once no call is out, and a call only once no summary is out", async () => {
	const gate = openCallGate<string>();

	await gate.callStarts("root");
	await gate.callStarts("fork");
	const summary = gate.summaryStarts();

	expect(await settles(summary)).toBe(false);
	gate.callEnds("root");
	expect(await settles(summary)).toBe(false);
	gate.callEnds("fork");
	const end = await summary;

	const call = gate.callStarts("root");

	expect(await settles(call)).toBe(false);
	end();
	expect(await settles(call)).toBe(true);
});

test("a call ended twice, or never started, changes nothing, and a waiting request that is aborted gives up", async () => {
	const gate = openCallGate<string>();

	gate.callEnds("never");
	await gate.callStarts("root");
	const abort = new AbortController();
	const waiting = gate.summaryStarts(abort.signal);

	abort.abort(new Error("run stopped"));
	await expect(waiting).rejects.toThrow("run stopped");
	gate.callEnds("root");
	gate.callEnds("root");
	expect(await settles(gate.summaryStarts())).toBe(true);
});
