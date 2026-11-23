import type { TObject } from "typebox";
import type { Json } from "./trace.ts";

/** What a request schema expects of a field, in words a program's author can act on: "must be -1 | 0 | 1, got true". Used for the message of a refused request. */

/** The part of a JSON Schema that TypeBox writes for the request schemas, as far as the messages use it. */
interface SchemaNode {
	readonly const?: Json;
	readonly anyOf?: readonly SchemaNode[];
	readonly type?: string;
	readonly minimum?: number;
	readonly maximum?: number;
	readonly maxLength?: number;
	readonly maxItems?: number;
	readonly items?: SchemaNode;
	readonly properties?: { readonly [name: string]: SchemaNode };
	readonly required?: readonly string[];
}

/** The values of a union of literals listed in full up to this many; more are cut, with their number. */
const MAX_LISTED = 16;

/** The longest `got` in a message, in characters. */
const MAX_GOT = 60;

const range = ({ minimum, maximum }: SchemaNode): string => {
	if (minimum !== undefined && maximum !== undefined) return ` from ${minimum} to ${maximum}`;

	if (minimum !== undefined) return ` >= ${minimum}`;

	if (maximum !== undefined) return ` <= ${maximum}`;

	return "";
};

/** `schema` as a type: literals as themselves, unions with `|`, objects as `{ name: type, other?: type }` down to two levels. */
export const describeSchema = (schema: SchemaNode | undefined, depth = 0): string => {
	if (schema === undefined) return "a value";

	if (schema.const !== undefined) return JSON.stringify(schema.const);

	if (schema.anyOf !== undefined) {
		const parts = [...new Set(schema.anyOf.map((member) => describeSchema(member, depth)))];

		return parts.length > MAX_LISTED ? `${parts.slice(0, MAX_LISTED).join(" | ")} | ... (${parts.length} in all)` : parts.join(" | ");
	}

	switch (schema.type) {
		case "integer":
			return `integer${range(schema)}`;
		case "number":
			return `number${range(schema)}`;
		case "string":
			return schema.maxLength === undefined ? "string" : `string of at most ${schema.maxLength} characters`;
		case "boolean":
			return "true | false";
		case "null":
			return "null";
		case "array":
			return `array of ${describeSchema(schema.items, depth + 1)}${schema.maxItems === undefined ? "" : ` (at most ${schema.maxItems})`}`;
		case "object": {
			const { properties, required = [] } = schema;

			if (properties === undefined || depth >= 2) return "object";

			return `{ ${Object.entries(properties)
				.map(([name, member]) => `${name}${required.includes(name) ? "" : "?"}: ${describeSchema(member, depth + 1)}`)
				.join(", ")} }`;
		}

		default:
			return "a value";
	}
};

/** `/a/b` as ["a", "b"], with JSON pointer escapes undone. */
const stepsOf = (pointer: string): string[] =>
	pointer === ""
		? []
		: pointer
				.slice(1)
				.split("/")
				.map((step) => step.replaceAll("~1", "/").replaceAll("~0", "~"));

/** The part of `schema` that `pointer` leads to, or the first union on the way (the schema of a field that is one of several shapes is that whole union), with where that is. `null` when `pointer` names a field the schema does not have. */
const resolve = (schema: SchemaNode, pointer: string): { schema: SchemaNode | undefined; at: string } | null => {
	let here: SchemaNode | undefined = schema;
	const taken: string[] = [];

	for (const step of stepsOf(pointer)) {
		if (here === undefined || here.anyOf !== undefined) break;

		if (here.type === "array") here = here.items;
		else if (here.properties !== undefined && Object.hasOwn(here.properties, step)) here = here.properties[step];
		else return null;
		taken.push(step);
	}

	return { schema: here, at: taken.length === 0 ? "" : `/${taken.join("/")}` };
};

const inside = (value: Json | undefined, step: string): Json | undefined => {
	if (Array.isArray(value)) return value[Number(step)];

	// SAFETY: a JSON value that is an Object and not an array is an object of members.
	return value instanceof Object ? (value as { readonly [key: string]: Json })[step] : undefined;
};

const got = (value: Json): string => {
	const text = JSON.stringify(value);

	return text.length > MAX_GOT ? `${text.slice(0, MAX_GOT)}...` : text;
};

/** Why `value` does not fit `schema` at `pointer`: what the schema expects there and what the request has. */
export const explainFit = (objectSchema: TObject, value: Json, pointer: string): string => {
	const schema: SchemaNode = JSON.parse(JSON.stringify(objectSchema));
	const found = resolve(schema, pointer);

	if (found === null) {
		const fields = Object.keys(schema.properties ?? {}).filter((name) => name !== "id" && name !== "kind");

		return `${pointer} is not a field of this request${fields.length === 0 ? "" : `; its fields are ${fields.join(", ")}`}`;
	}

	const present = stepsOf(found.at).reduce<Json | undefined>(inside, value);
	const expected = describeSchema(found.schema);
	const subject = found.at === "" ? "the request" : found.at;

	return present === undefined ? `${subject} is missing; it must be ${expected}` : `${subject} must be ${expected}, got ${got(present)}`;
};
