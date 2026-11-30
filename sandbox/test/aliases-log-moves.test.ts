import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { connect } from "../../mcsdk/src/client.ts";
import { reflexMember } from "../../mcsdk/src/reflex.ts";
import defaults from "../ai-defaults.json";
import { Value } from "typebox/value";
import { AiConfig, configuredAiOptions } from "../src/ai-config.ts";
import { listPrice, NO_PRICE } from "../src/models/prices.ts";
import { parseSandboxRequest } from "../src/protocol.ts";
import { simRun } from "./support.ts";

test("every default alias resolves through the configured provider, at its list price unless the AI config prices its model", () => {
	const endpoints = { ANTHROPIC_BASE_URL: "http://localhost", ANTHROPIC_API_KEY: "fake" };

	for (const priced of [false, true]) {
		const prices = priced ? Object.fromEntries(Object.values(defaults.aliases).map(({ model }) => [model, NO_PRICE])) : undefined;
		const ai = configuredAiOptions(Value.Parse(AiConfig, { ...defaults, prices }), "/unused", () => fetch, endpoints);

		for (const [name, configured] of Object.entries(defaults.aliases)) {
			const alias = ai.aliases[name];

			expect(alias).toMatchObject({ kind: name === "decision" ? "decision" : "llm", paid: !priced });
			expect(alias?.target.id).toBe(configured.model);

			if (name !== "decision") expect(ai.models.getModel("claude", configured.model)?.cost).toEqual(priced ? NO_PRICE : listPrice(configured.model));
		}
	}

	expect(defaults.aliases.main).toEqual(defaults.aliases.opus);
});

test("a table whose prices name a model no alias uses does not start", () => {
	const raw = Value.Parse(AiConfig, { aliases: { main: { route: "anthropic", model: "claude-haiku-5-5" } }, prices: { "claude-haiku-5-6": NO_PRICE } });

	expect(() => configuredAiOptions(raw, "/unused", () => fetch, { ANTHROPIC_BASE_URL: "http://localhost", ANTHROPIC_API_KEY: "fake" })).toThrow("claude-haiku-5-6");
});

const ROUTE_MODELS = {
	anthropic: ["claude-haiku-5-5", "claude-unlisted"],
	openai: ["gpt-6-luna", "gpt-unlisted"],
	typesafeai: [defaults.aliases.decision.model],
} as const;

const PREFIXES = { anthropic: "ANTHROPIC", openai: "OPENAI", typesafeai: "TYPESAFEAI" } as const;

const ROUTES = ["anthropic", "openai", "typesafeai"] as const;

test("a table starts when each Anthropic or OpenAI alias has its endpoint pair and a list or configured price, prices every alias, and scrubs every key it is given", () => {
	hegel.test((tc) => {
		const aliases = tc.draw(gs.arrays(gs.sampledFrom(ROUTES.flatMap((route) => ROUTE_MODELS[route].map((model) => ({ route, model })))), { maxSize: 4 }));

		const env = Object.fromEntries(
			Object.values(PREFIXES).flatMap((prefix) => [`${prefix}_BASE_URL`, `${prefix}_API_KEY`].flatMap((name) => (tc.draw(gs.booleans()) ? [[name, `value-${name}`]] : []))),
		);

		const rate = () => tc.draw(gs.sampledFrom([0, 0.5, 3]));
		const named = [...new Set(aliases.map(({ model }) => model))];
		const prices = Object.fromEntries(named.flatMap((model) => (tc.draw(gs.booleans()) ? [[model, { input: rate(), output: rate(), cacheRead: rate(), cacheWrite: rate() }]] : [])));
		const raw = Value.Parse(AiConfig, { aliases: Object.fromEntries(aliases.map((alias, index) => [`a${index}`, alias])), prices });

		const starts = aliases.every(
			({ route, model }) => route === "typesafeai" || (`${PREFIXES[route]}_BASE_URL` in env && `${PREFIXES[route]}_API_KEY` in env && (model in prices || !model.endsWith("unlisted"))),
		);

		const ai = Result.try(() => configuredAiOptions(raw, "/unused", () => fetch, env));

		expect(ai.isOk()).toBe(starts);

		if (ai.isErr()) return;

		for (const [index, { route, model }] of aliases.entries()) {
			const alias = ai.value.aliases[`a${index}`];
			const configured = prices[model];

			expect([alias?.route, alias?.kind]).toEqual([route, route === "typesafeai" ? "decision" : "llm"]);

			if (configured !== undefined) expect([alias?.target.cost, alias?.paid]).toEqual([configured, Object.values(configured).some((each) => each > 0)]);
			else expect(alias?.paid).toBe(true);
		}

		expect([...(ai.value.secrets ?? [])].sort()).toEqual(
			Object.entries(env)
				.flatMap(([name, value]) => (name.endsWith("_API_KEY") ? [value] : []))
				.sort(),
		);
	});
});

test("the TypeSafe endpoint is read at each decision, so the default table starts without it and only the decision fails", async () => {
	const env: NodeJS.ProcessEnv = { ANTHROPIC_BASE_URL: "http://localhost", ANTHROPIC_API_KEY: "fake" };
	const ai = configuredAiOptions(Value.Parse(AiConfig, defaults), "/unused", () => fetch, env);
	const decision = ai.aliases.decision;

	if (decision?.kind !== "decision") throw new Error("the default decision alias is not a decision model");
	const ask = () => ai.models.classify(decision.target, { state: { prompt: "?" }, questions: { decision: { type: "choice", instructions: "?", criteria: { a: "a", b: "b" } } } });

	expect((await ask()).errorMessage).toContain("TYPESAFEAI_BASE_URL");

	const asked: string[] = [];

	const service = Bun.serve({
		port: 0,
		fetch: (request) => {
			asked.push(`${new URL(request.url).pathname} ${request.headers.get("authorization")}`);

			return Response.json({ answers: { decision: { probabilities: { a: 1, b: 0 } } } });
		},
	});

	try {
		Object.assign(env, { TYPESAFEAI_BASE_URL: `http://127.0.0.1:${service.port}/v1`, TYPESAFEAI_API_KEY: "decision-key" });
		expect((await ask()).answers.decision).toMatchObject({ choice: "a" });
		expect(asked).toEqual(["/v1/decisions Bearer decision-key"]);
	} finally {
		service.stop(true);
	}
});

test("reflex asks the default decision alias when the caller names no model", async () => {
	const run = await simRun();

	try {
		const sdk = await run.control();
		const asked: string[] = [];

		const reflex = reflexMember(sdk.core, {
			decide: async (args) => {
				asked.push(args.model);

				// SAFETY: ask-main is one of the supplied choices; the cast only satisfies the generic return type.
				return Result.ok({ choice: "ask-main", probabilities: {} }) as Awaited<ReturnType<typeof sdk.ai.decide<typeof args.choices>>>;
			},
		});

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
			expect(run.lines().find((line) => line.span === answer.value.span)).toMatchObject({
				kind: "log",
				name: "agent.check",
				execution: expect.stringMatching(/^x-/),
				attrs: { level, text: "hello", count: 2, flag: false, absent: null },
			});
		}

		expect(await sdk.log.info("bad event")).toMatchObject({ status: "error", error: { kind: "BadArgument" } });
		expect(
			new Set(
				run
					.lines()
					.filter((line) => line.kind === "log")
					.map((line) => line.execution),
			).size,
		).toBe(1);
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
