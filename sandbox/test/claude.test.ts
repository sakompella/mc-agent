import { expect, test } from "bun:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { claudeProvider } from "../src/models/claude.ts";

const CONTEXT = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }] });

test("any model id an alias names reaches the Anthropic request unchanged, thinking adaptively at the main loop's effort", async () => {
	await hegel.testAsync(async (tc) => {
		const id = tc.draw(gs.text({ minSize: 1, maxSize: 120 }));
		const provider = claudeProvider({ baseUrl: "http://claude.test", apiKey: "not-a-key" }, id);
		const model = provider.getModels().find((candidate) => candidate.id === id);

		if (model === undefined) throw new Error("the alias's model was not registered");
		let payload: unknown;
		await provider
			.streamSimple(model, CONTEXT, {
				reasoning: "medium",
				apiKey: "not-a-key",
				onPayload: (body) => {
					payload = body;
					throw new Error("stop before sending");
				},
			})
			.result();
		expect(payload).toMatchObject({ model: id, thinking: { type: "adaptive" }, output_config: { effort: "medium" } });
	});
});
