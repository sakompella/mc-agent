import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { claudeEndpoint, OPUS_MEDIUM, SONNET_MEDIUM, thinkingFields } from "../src/claude.ts";
import { Harness } from "../src/sim/harness.ts";
import { anthropicBody, captureMainRequests } from "./request-bodies.ts";

const VALUE = fc.string({ minLength: 1 });

const absent = fc.constantFrom<string | undefined>(undefined, "");

describe("the Claude endpoint", () => {
	test("both variables set give the endpoint", () => {
		fc.assert(
			fc.property(VALUE, VALUE, (baseUrl, apiKey) => {
				const endpoint = claudeEndpoint({ ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: apiKey });
				expect(endpoint.isOk() && endpoint.value).toEqual({ baseUrl, apiKey });
			}),
		);
	});

	test("a variable that is unset or empty is an error that names it and no value", () => {
		fc.assert(
			fc.property(VALUE, absent, absent, (given, noUrl, noKey) => {
				const url = claudeEndpoint({ ANTHROPIC_BASE_URL: noUrl, ANTHROPIC_API_KEY: given });
				const key = claudeEndpoint({ ANTHROPIC_BASE_URL: given, ANTHROPIC_API_KEY: noKey });
				const both = claudeEndpoint({ ANTHROPIC_BASE_URL: noUrl, ANTHROPIC_API_KEY: noKey });
				expect(url.isErr() && url.error.message).toContain("ANTHROPIC_BASE_URL");
				expect(url.isErr() && url.error.message).not.toContain("ANTHROPIC_API_KEY");
				expect(key.isErr() && key.error.message).toContain("ANTHROPIC_API_KEY");
				expect(key.isErr() && key.error.message).not.toContain("ANTHROPIC_BASE_URL");
				expect(both.isErr() && both.error.message).toMatch(/ANTHROPIC_BASE_URL.*ANTHROPIC_API_KEY/u);
			}),
		);
	});

	test("the message says where to set them and never carries the other value", () => {
		const secret = "sk-test-SECRET-0123456789";
		const missing = claudeEndpoint({ ANTHROPIC_BASE_URL: "", ANTHROPIC_API_KEY: secret });
		expect(missing.isErr() && missing.error.message).toContain(".env");
		expect(missing.isErr() && missing.error.message).not.toContain(secret);
	});
});

describe("the mind's model", () => {
	for (const spec of [OPUS_MEDIUM, SONNET_MEDIUM]) {
		test(`the provider sends ${spec.id} with exactly the thinking fields its spec names`, async () => {
			const h = await Harness.create();
			const calls = captureMainRequests(h);
			await h.start();
			await h.run(1000);
			await h.finish();
			const [request] = calls;

			if (request === undefined) throw new Error("the main model was sent no request");
			const { main } = JSON.parse(await anthropicBody(request.context, request.options, spec.id));
			expect(main.model).toBe(spec.id);
			const fields = thinkingFields(spec.thinking);
			expect(main.thinking).toEqual(fields.thinking);
			expect(main.output_config).toEqual(fields.output_config);
		});
	}
});
