import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type ActAnswer, openActs } from "../src/act.ts";
import { hostEnv, MCSDK_DIR, type SimRuntime, simRuntime } from "./support.ts";

const PROGRAM = join(MCSDK_DIR, "commands", "act.ts");

let t: SimRuntime | null = null;

afterEach(async () => {
	await t?.stop();
	t = null;
});

const replied = (answer: ActAnswer) => {
	if (answer.kind !== "replied") throw new Error(`the act failed: ${answer.message}`);

	return answer.reply;
};

describe("acts in a warm runtime, against the game simulator", () => {
	test("one runtime answers each snippet with its value, output and the state after it, keeps `kept` between snippets, and answers a throw as not ok", async () => {
		t = await simRuntime();
		const env = await hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket);
		const acts = openActs(PROGRAM);
		const act = (code: string, timeoutMs = 20_000) => acts.run(code, { env, span: "act-span", timeoutMs, signal: undefined });

		const first = await act("kept.n = 41; console.log('hello'); return kept.n + 1;");

		expect(first).toMatchObject({ kind: "replied", started: true });
		expect(replied(first)).toMatchObject({ act: 1, ok: true, result: "42", output: "hello" });
		expect(replied(first).state).toContain("camera yaw");

		const second = await act("(await core.look({ yaw: 10, pitch: 0 })).isOk() && kept.n");

		expect(second).toMatchObject({ kind: "replied", started: false });
		expect(replied(second)).toMatchObject({ act: 2, ok: true, result: "41" });

		const third = await act("throw new Error('no table here')");

		expect(replied(third).ok).toBe(false);
		expect(replied(third).result).toContain("no table here");
	});

	test("a snippet past its timeout kills the runtime, and the next act starts a new one without `kept`", async () => {
		t = await simRuntime();
		const env = await hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket);
		const acts = openActs(PROGRAM);
		const act = (code: string, timeoutMs = 20_000) => acts.run(code, { env, span: "act-span", timeoutMs, signal: undefined });

		replied(await act("kept.left = true"));
		const stuck = await act("await new Promise(() => undefined)", 500);

		expect(stuck).toMatchObject({ kind: "failed", started: false });

		const after = await act("kept.left ?? 'gone'");

		expect(after).toMatchObject({ kind: "replied", started: true });
		expect(replied(after).result).toBe("gone");
	});
});
