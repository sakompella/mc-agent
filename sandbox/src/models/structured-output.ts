import type { StreamOptions } from "@earendil-works/pi-ai";
import { Result } from "better-result";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Json } from "../trace.ts";

/** A JSON Schema, or any JSON object inside one. */
export type JsonSchema = { readonly [key: string]: Json };

type OnPayload = NonNullable<StreamOptions["onPayload"]>;

/** What is wrong with an answer schema, at a JSON pointer into it. */
export type SchemaProblem = { pointer: string; message: string };

/** How one provider API takes a JSON Schema for its answer, and the keywords it rejects in one. */
type AnswerFormat = { unsupported: ReadonlySet<string>; attach: (schema: JsonSchema) => OnPayload };

const ClaudePayload = Type.Object({ output_config: Type.Optional(Type.Object({})) });

const ResponsesPayload = Type.Object({});

const CLAUDE: AnswerFormat = {
	unsupported: new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minItems", "maxItems", "uniqueItems", "minProperties", "maxProperties"]),
	attach: (schema) => (payload) => (Value.Check(ClaudePayload, payload) ? { ...payload, output_config: { ...payload.output_config, format: { type: "json_schema", schema } } } : undefined),
};

const RESPONSES: AnswerFormat = {
	unsupported: new Set(["uniqueItems", "minProperties", "maxProperties"]),
	attach: (schema) => (payload) => (Value.Check(ResponsesPayload, payload) ? { ...payload, text: { format: { type: "json_schema", name: "answer", strict: true, schema } } } : undefined),
};

const SUBSCHEMA = new Set(["items"]);

const SUBSCHEMA_LISTS = new Set(["prefixItems", "anyOf"]);

/** Keywords strict output refuses on both routes: everything but `anyOf` that combines or conditions schemas. */
const REFUSED = new Set(["allOf", "oneOf", "not", "if", "then", "else", "dependentRequired", "dependentSchemas"]);

const SUBSCHEMA_MAPS = new Set(["properties", "$defs", "definitions"]);

const isObject = (value: Json): value is JsonSchema => value instanceof Object && !Array.isArray(value);

/** Whether `node` describes objects, alone (`type: "object"`) or in a union such as `type: ["object", "null"]`. */
const describesObjects = (node: JsonSchema): boolean => node.type === "object" || (Array.isArray(node.type) && node.type.includes("object"));

const escapePointer = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1");

const objectProblem = (node: JsonSchema, at: string): SchemaProblem | undefined => {
	if (node.patternProperties !== undefined) return { pointer: `${at}/patternProperties`, message: "an object schema cannot use patternProperties; name its properties" };

	if (node.additionalProperties !== undefined && node.additionalProperties !== false) return { pointer: `${at}/additionalProperties`, message: "additionalProperties must be false or left out" };
	const required = Array.isArray(node.required) ? node.required : [];
	const properties = node.properties !== undefined && isObject(node.properties) ? Object.keys(node.properties) : [];
	const optional = properties.find((key) => !required.includes(key));

	return optional === undefined
		? undefined
		: { pointer: `${at}/properties/${escapePointer(optional)}`, message: "every property must be listed in required; allow null with anyOf for a value that may be absent" };
};

/**
 * `schema` as strict output takes it: every object schema closed (a missing `additionalProperties` is sent as false) and the `unsupported` keywords left out.
 * Strict output needs an object at the root, every object schema closed with every property required, and no combining keyword but `anyOf`, so another schema is a problem.
 */
export const strictSchema = (schema: JsonSchema, unsupported: ReadonlySet<string> = new Set()): Result<JsonSchema, SchemaProblem> => {
	const problems: SchemaProblem[] = schema.type === "object" ? [] : [{ pointer: "/type", message: "the root of an answer schema must have type object" }];

	const walk = (node: JsonSchema, at: string): JsonSchema => {
		const refused = Object.keys(node).find((key) => REFUSED.has(key));

		const problem =
			refused === undefined
				? describesObjects(node)
					? objectProblem(node, at)
					: undefined
				: { pointer: `${at}/${refused}`, message: `strict structured output does not take ${refused}; use anyOf, or check the answer after the call` };

		if (problem !== undefined) problems.push(problem);

		const kept = Object.fromEntries(
			Object.entries(node)
				.filter(([key]) => !unsupported.has(key))
				.map(([key, value]) => [key, inner(key, value, `${at}/${escapePointer(key)}`)]),
		);

		return describesObjects(node) ? { ...kept, additionalProperties: false } : kept;
	};

	const inner = (key: string, value: Json, at: string): Json => {
		if (SUBSCHEMA.has(key) && isObject(value)) return walk(value, at);

		if (SUBSCHEMA_LISTS.has(key) && Array.isArray(value)) return value.map((item, index) => (isObject(item) ? walk(item, `${at}/${index}`) : item));

		if (SUBSCHEMA_MAPS.has(key) && isObject(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, isObject(item) ? walk(item, `${at}/${escapePointer(name)}`) : item]));

		return value;
	};

	const closed = walk(schema, "");
	const first = problems[0];

	return first === undefined ? Result.ok(closed) : Result.err(first);
};

/**
 * The provider's native request for an answer that fits `schema`, as a pi-ai `onPayload` hook (Claude's `output_config.format`, or strict
 * Responses `text.format`), with the schema as `strictSchema` makes it. The keywords the API rejects are left out, so the answer must still be checked against the whole schema.
 */
export const structuredOutput = (api: string, schema: JsonSchema): Result<OnPayload, SchemaProblem> => {
	const format = api === "anthropic-messages" ? CLAUDE : api === "openai-responses" ? RESPONSES : undefined;

	if (format === undefined) return Result.err({ pointer: "", message: "this alias's model API takes no answer schema" });

	return strictSchema(schema, format.unsupported).map(format.attach);
};
