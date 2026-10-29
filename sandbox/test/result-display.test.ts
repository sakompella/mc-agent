import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import { connect } from "../../mcsdk/src/client.ts";
import { type SimRun, simRun } from "./support.ts";

describe("console.log of an SDK result shows Ok(value) or Err(error), not better-result's methods", () => {
	let run: SimRun;

	beforeAll(async () => {
		run = await simRun();
	});

	afterAll(async () => {
		await run.stop();
	});

	test("a move's Applied prints as Ok of the value, on one line", async () => {
		const sdk = await run.control();
		const moved = await sdk.core.move({ forward: 1, strafe: 0, durationMs: 200 });

		expect(moved.isOk()).toBe(true);
		expect(Bun.inspect(moved)).toBe(`Ok(${inspect(moved.isOk() ? moved.value : null, { breakLength: Infinity })})`);
		expect(Bun.inspect(moved)).not.toContain("tapBothAsync");
	});

	test("a refused action prints as Err of the plumbing error", async () => {
		const sdk = connect(run.layout.socket);

		expect(Bun.inspect(await sdk.core.look({ yaw: 10, pitch: 0 }))).toStartWith("Err({ kind: 'NoControl', phase: 'ownership', message: ");
	});
});
