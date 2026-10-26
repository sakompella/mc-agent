import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { connect } from "../../mcsdk/src/client.ts";
import { reflexMember } from "../../mcsdk/src/reflex.ts";
import defaults from "../ai-defaults.json";
import { Value } from "typebox/value";
import { AiConfig, configuredAiOptions } from "../src/ai-config.ts";
import { parseSandboxRequest } from "../src/protocol.ts";
import { simRun } from "./support.ts";

test("every default alias resolves through the configured provider, and the decision alias is the paid one", () => {
	const ai = configuredAiOptions(Value.Parse(AiConfig, defaults), "/unused", () => fetch, { ANTHROPIC_BASE_URL: "http://localhost", ANTHROPIC_API_KEY: "fake" });

	for (const [name, configured] of Object.entries(defaults.aliases)) {
		const alias = ai.aliases[name];

		if (name === "decision") {
			expect(alias).toMatchObject({ kind: "decision", paid: true });
			expect(alias?.target.id).toBe(configured.model);
		} else {
			expect(alias).toMatchObject({ kind: "llm", paid: false });
			expect(ai.models.getModel("claude", configured.model)?.id).toBe(configured.model);
		}
	}

	expect(defaults.aliases.main).toEqual(defaults.aliases.opus);
});

test("reflex asks the default decision alias when the caller names no model", async () => {
	const run = await simRun();

	try {
		const sdk = await run.control();
		const asked: string[] = [];

		const reflex = reflexMember(sdk.core, { decide: async (args) => {
			asked.push(args.model);

			// SAFETY: ask-main is one of the supplied choices; the cast only satisfies the generic return type.
			return Result.ok({ choice: "ask-main", probabilities: {} }) as Awaited<ReturnType<typeof sdk.ai.decide<typeof args.choices>>>;
		} });

		await reflex.run({ instruction: "walk", maxMs: 1000 });
		expect(asked.length).toBeGreaterThan(0);
		expect(asked.every((model) => model in defaults.aliases)).toBe(true);
	} finally {
		await run.stop();
	}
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
		const sdk = connect(run.layout.socket);

		for (const level of ["info", "warn", "error"] as const) {
			const answer = await sdk.log[level]("agent.check", { text: "hello", count: 2, flag: false, absent: null });

			expect(answer.isOk()).toBe(true);

			if (answer.isErr()) throw new Error(answer.error.kind);
			expect(run.lines().find((line) => line.span === answer.value.span)).toMatchObject({ kind: "log", name: "agent.check", execution: expect.stringMatching(/^x-/), attrs: { level, text: "hello", count: 2, flag: false, absent: null } });
		}

		expect(await sdk.log.info("bad event")).toMatchObject({ status: "error", error: { kind: "BadArgument" } });
		expect(new Set(run.lines().filter((line) => line.kind === "log").map((line) => line.execution)).size).toBe(1);
	} finally {
		await run.stop();
	}
});


test("a trace write failure is a typed SDK log refusal", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket);

		await sdk.core.observe();
		run.trace.close();
		expect(await sdk.log.info("agent.check")).toMatchObject({ status: "error", error: { kind: "TraceFailed" } });
	} finally {
		await run.broker.stop();
		run.sim.stop();
		run.remove();
	}
});
