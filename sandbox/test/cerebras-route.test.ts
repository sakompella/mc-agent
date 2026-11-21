import { expect, test } from "bun:test";
import { Value } from "typebox/value";
import { AiConfig, configuredAiOptions } from "../src/ai-config.ts";

const KIMI = Value.Parse(AiConfig, { aliases: { main: { route: "cerebras", model: "kimi-k3.1-pro", effort: "high" } } });

const start = (env: NodeJS.ProcessEnv) => configuredAiOptions(KIMI, "/unused", () => fetch, env);

const ROUTE = { CEREBRAS_BASE_URL: "http://route.test/v1", CEREBRAS_API_KEY: "route-key" };

test("a dedicated Cerebras model's requests name the endpoint ID the environment gives, and its name where it gives none", () => {
	expect(start({ ...ROUTE, CEREBRAS_KIMI_K3_1_PRO_ENDPOINT_ID: "ep-123" }).aliases.main?.target).toMatchObject({ id: "ep-123", baseUrl: "http://route.test/v1" });
	expect(start(ROUTE).aliases.main?.target.id).toBe("kimi-k3.1-pro");
});

test("a dedicated endpoint with its own base URL and key is called there, its key is scrubbed, and the route's pair is not needed", () => {
	const ai = start({ CEREBRAS_KIMI_K3_1_PRO_BASE_URL: "http://dedicated.test/v1", CEREBRAS_KIMI_K3_1_PRO_API_KEY: "dedicated-key" });

	expect(ai.aliases.main?.target).toMatchObject({ baseUrl: "http://dedicated.test/v1", provider: "cerebras-kimi-k3.1-pro" });
	expect(ai.secrets).toEqual(["dedicated-key"]);
	expect(() => start({})).toThrow("the cerebras route requires CEREBRAS_BASE_URL");
});

test("the endpoint ID settings are the dedicated model's alone: a shared Cerebras model keeps its name and the route's pair", () => {
	const shared = Value.Parse(AiConfig, { aliases: { main: { route: "cerebras", model: "qwen-3.8-27b" } } });

	const ai = configuredAiOptions(shared, "/unused", () => fetch, { ...ROUTE, CEREBRAS_QWEN_3_8_27B_ENDPOINT_ID: "ignored" });

	expect(ai.aliases.main?.target).toMatchObject({ id: "qwen-3.8-27b", provider: "cerebras", baseUrl: "http://route.test/v1" });
});
