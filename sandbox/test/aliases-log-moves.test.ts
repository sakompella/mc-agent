import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { connect } from "../../mcsdk/src/client.ts";
import defaults from "../ai-defaults.json";
import { Value } from "typebox/value";
import { AiConfig, configuredAiOptions } from "../src/ai-config.ts";
import { parseSandboxRequest } from "../src/protocol.ts";
import { simRun } from "./support.ts";

test("every default alias resolves through the configured provider", () => {
	const ai = configuredAiOptions(Value.Parse(AiConfig, defaults), "/unused", () => fetch, { ANTHROPIC_BASE_URL: "http://localhost", ANTHROPIC_API_KEY: "fake" });

	for (const [name, configured] of Object.entries(defaults.aliases)) {
		const alias = ai.aliases[name];
		expect(alias?.paid).toBe(false);
		expect(alias?.kind).toBe("llm");
		expect(ai.models.getModel("claude", configured.model)?.id).toBe(configured.model);
	}

	expect(defaults.aliases.main).toEqual(defaults.aliases.opus);
});

test("the broker accepts integer move durations through 30 seconds only", () => {
	hegel.test((tc) => {
		const durationMs = tc.draw(gs.integers({ minValue: -100, maxValue: 31_000 }));
		const parsed = parseSandboxRequest(JSON.stringify({ id: "m", kind: "move", forward: 1, strafe: 0, durationMs }));

		expect(parsed.isOk()).toBe(durationMs >= 1 && durationMs <= 30_000);
	});
});

test("SDK logs preserve scalar fields, severity and execution without control", async () => {
	const run = await simRun();

	try {
		const execution = await run.register();
		const sdk = connect(run.layout.socket, execution.token);

		for (const level of ["info", "warn", "error"] as const) {
			const answer = await sdk.log[level]("agent.check", { text: "hello", count: 2, flag: false, absent: null });

			expect(answer.ok).toBe(true);

			if (!answer.ok) throw new Error(answer.error.kind);
			expect(run.lines().find((line) => line.span === answer.value.span)).toMatchObject({ kind: "log", name: "agent.check", execution: execution.execution, attrs: { level, text: "hello", count: 2, flag: false, absent: null } });
		}

		expect(await sdk.log.info("bad event")).toMatchObject({ ok: false, error: { kind: "BadArgument" } });
		await run.runtime({ kind: "execution.end", execution: execution.execution });
		expect(await sdk.log.info("ended")).toMatchObject({ ok: false, error: { kind: "ClientGone" } });
	} finally {
		await run.stop();
	}
});
