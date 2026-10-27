import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { claudeProvider } from "../src/models/claude.ts";
import { type JsonSchema, structuredOutput } from "../src/models/structured-output.ts";

/** A drawn schema, what each API should be sent for it, and whether strict structured output can take it. */
type Drawn = { schema: JsonSchema; claude: JsonSchema; codex: JsonSchema; strict: boolean };

const NAMES = gs.oneOf(gs.sampledFrom(["minimum", "items", "type", "required", "uniqueItems", "a/b", "~"]), gs.text({ maxSize: 6 }));

const CLOSINGS: JsonSchema[] = [{}, { additionalProperties: false }];

const OPEN: JsonSchema[] = [{ additionalProperties: true }, { additionalProperties: { type: "string" } }, { patternProperties: { "^x": { type: "string" } } }];

/** True about one draw in ten, so most drawn schemas stay strict and their translation gets checked. */
const rarely = (tc: hegel.TestCase): boolean => tc.draw(gs.integers({ minValue: 0, maxValue: 9 })) === 0;

const drawSchema = (tc: hegel.TestCase, depth: number): Drawn => {
	const kind = rarely(tc)
		? tc.draw(gs.sampledFrom(["refused", "array"]))
		: depth === 0
			? "object"
			: tc.draw(gs.sampledFrom(depth >= 3 ? ["integer", "string"] : ["integer", "string", "array", "anyOf", "object"]));

	if (kind === "integer") {
		const bounds: JsonSchema = tc.draw(gs.booleans()) ? { minimum: 0, exclusiveMaximum: 9, multipleOf: 2 } : {};

		return { schema: { type: "integer", ...bounds }, claude: { type: "integer" }, codex: { type: "integer", ...bounds }, strict: true };
	}

	if (kind === "string") {
		const schema = { type: "string", minLength: 1, maxLength: 8, pattern: "^[a-z]+$" };

		return { schema, claude: schema, codex: schema, strict: true };
	}

	if (kind === "array") {
		const item = drawSchema(tc, depth + 1);
		const unique: JsonSchema = tc.draw(gs.booleans()) ? { uniqueItems: true } : {};

		return {
			schema: { type: "array", items: item.schema, minItems: 1, maxItems: 3, ...unique },
			claude: { type: "array", items: item.claude },
			codex: { type: "array", items: item.codex, minItems: 1, maxItems: 3 },
			strict: item.strict,
		};
	}

	if (kind === "refused") {
		const schema = { type: "string", [tc.draw(gs.sampledFrom(["allOf", "oneOf", "not", "if", "then", "else", "dependentRequired", "dependentSchemas"]))]: { const: "a" } };

		return { schema, claude: schema, codex: schema, strict: false };
	}

	if (kind === "anyOf") {
		const options = [drawSchema(tc, depth + 1), drawSchema(tc, depth + 1)];

		return {
			schema: { anyOf: options.map((option) => option.schema) },
			claude: { anyOf: options.map((option) => option.claude) },
			codex: { anyOf: options.map((option) => option.codex) },
			strict: options.every((option) => option.strict),
		};
	}

	const names = [...new Set(tc.draw(gs.arrays(NAMES, { maxSize: 3 })))];
	const properties = names.map((name): [string, Drawn] => [name, drawSchema(tc, depth + 1)]);
	const required = rarely(tc) ? names.slice(1) : names;
	const additional = tc.draw(gs.sampledFrom(rarely(tc) ? OPEN : CLOSINGS));
	const type = depth > 0 && tc.draw(gs.booleans()) ? ["object", "null"] : "object";

	const of = (pick: (drawn: Drawn) => JsonSchema) => Object.fromEntries(properties.map(([name, drawn]) => [name, pick(drawn)]));

	return {
		schema: { type, properties: of((drawn) => drawn.schema), required, minProperties: 0, ...additional },
		claude: { type, properties: of((drawn) => drawn.claude), required, additionalProperties: false },
		codex: { type, properties: of((drawn) => drawn.codex), required, additionalProperties: false },
		strict:
			required.length === names.length &&
			(!("additionalProperties" in additional) || additional.additionalProperties === false) &&
			!("patternProperties" in additional) &&
			properties.every(([, drawn]) => drawn.strict),
	};
};

const MODEL = claudeProvider({ baseUrl: "http://127.0.0.1:1", apiKey: "unused" }).getModels()[0]!;

test("an answer schema is sent closed and stripped of what the API rejects, or refused when strict output cannot take it", () => {
	hegel.test(
		(tc) => {
			const drawn = drawSchema(tc, 0);
			const payload = { model: "m", output_config: { effort: "low" } };
			const accepted = drawn.strict && drawn.schema.type === "object";
			const claude = structuredOutput("anthropic-messages", drawn.schema);
			const codex = structuredOutput("openai-responses", drawn.schema);

			expect([claude.isOk(), codex.isOk()]).toEqual([accepted, accepted]);

			if (claude.isOk()) expect(claude.value(payload, MODEL)).toEqual({ model: "m", output_config: { effort: "low", format: { type: "json_schema", schema: drawn.claude } } });

			if (codex.isOk()) expect(codex.value(payload, MODEL)).toEqual({ ...payload, text: { format: { type: "json_schema", name: "answer", strict: true, schema: drawn.codex } } });
		},
		{ testCases: 300 },
	);
});
