import { afterEach, describe, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ActAnswer, openActs } from "../src/act.ts";
import { hostEnv, MCSDK_DIR, readTrace, type SimRuntime, simRuntime } from "./support.ts";

const PROGRAM = join(MCSDK_DIR, "commands", "act.ts");

let t: SimRuntime | null = null;

let env: Awaited<ReturnType<typeof hostEnv>> | null = null;

afterEach(async () => {
	await env?.cleanup(BACKGROUND_CONTEXT);
	env = null;
	await t?.stop();
	t = null;
});

const replied = (answer: ActAnswer) => {
	if (answer.kind !== "replied") throw new Error(`the act failed: ${answer.message}`);

	return answer.reply;
};

/** Acts in a host environment of a runtime against the simulator; the environment's cleanup, after each test, ends the act runtimes it started. */
const openSimActs = async () => {
	t = await simRuntime();
	const actsEnv = await hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket);
	const acts = openActs(PROGRAM);

	env = actsEnv;

	return (code: string, timeoutMs = 20_000, stateAfter = true) => acts.run(code, { env: actsEnv, span: "act-span", timeoutMs, signal: undefined, stateAfter });
};

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);

		return true;
	} catch {
		return false;
	}
};

describe("acts in a warm runtime, against the game simulator", () => {
	test("one runtime answers each snippet with its value, output and the state after it, keeps `kept` between snippets, and answers a throw as not ok", async () => {
		const act = await openSimActs();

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

	test("a snippet reads the state only when it uses the variable `state`, and a reply carries the state after its snippet only when asked", async () => {
		const act = await openSimActs();
		const reads = () => readTrace(t?.runtime.layout.trace ?? "").filter((line) => line.kind === "observation" && line.name === "state").length;

		const unread = [
			await act("const o = { value: { state: 1 } }; return o.value.state", 20_000, false),
			await act("(({ state }) => state)({ state: 2 })", 20_000, false),
			await act("const x = ;", 20_000, false),
		].map(replied);

		expect(unread).toMatchObject([
			{ ok: true, result: "1", state: null },
			{ ok: true, result: "2", state: null },
			{ ok: false, state: null },
		]);
		expect(replied(await act("state.camera.yaw", 20_000, false))).toMatchObject({ ok: true, result: "0", state: null });

		for (let tries = 0; tries < 100 && reads() === 0; tries++) await Bun.sleep(20);
		expect(reads()).toBe(1);
	});

	test("a snippet past its timeout kills the runtime, and the next act starts a new one without `kept`", async () => {
		const act = await openSimActs();

		replied(await act("kept.left = true"));
		const stuck = await act("await new Promise(() => undefined)", 500);

		expect(stuck).toMatchObject({ kind: "failed", started: false });

		const after = await act("kept.left ?? 'gone'");

		expect(after).toMatchObject({ kind: "replied", started: true });
		expect(replied(after).result).toBe("gone");
	});
});

test("a runtime whose parent dies without ending it ends by itself", async () => {
	const dir = mkdtempSync(join(tmpdir(), "act-orphan-"));
	const starter = `console.log(Bun.spawn(["bun", ${JSON.stringify(PROGRAM)}, ${JSON.stringify(dir)}], { stdout: "inherit", detached: true }).pid);`;
	const parent = Bun.spawn(["bun", "-e", starter], { stdout: "pipe" });
	const reader = parent.stdout.getReader();
	let seen = "";

	while (!seen.includes('{"ready":true}')) {
		const chunk = await reader.read();

		if (chunk.done) break;
		seen += new TextDecoder().decode(chunk.value);
	}

	const runtime = Number.parseInt(seen, 10);

	try {
		expect(seen).toContain('{"ready":true}');
		parent.kill("SIGKILL");
		await parent.exited;
		const deadline = performance.now() + 3000;

		while (alive(runtime) && performance.now() < deadline) await Bun.sleep(50);
		expect(alive(runtime)).toBe(false);
	} finally {
		if (alive(runtime)) process.kill(runtime, "SIGKILL");
	}
});
