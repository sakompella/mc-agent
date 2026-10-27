/** A JSON value as `JSON.parse` reads it. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/** A JSON value as `parseJson` reads it: an integer past 2^53 stays exact as a bigint, as Python reads it. */
export type RecordJson = null | boolean | number | bigint | string | readonly RecordJson[] | { readonly [key: string]: RecordJson };

/** A number Python reads or makes as a float, written as Python writes it (`1.0`, `1e-05`); beside it a JavaScript number is Python's int. */
export class PythonFloat {
	constructor(readonly value: number) {}
}

/** JSON as Python holds it, ints and floats apart, as `parsePython` reads it. `Json` and `RecordJson` are parts of it. */
export type PythonJson = null | boolean | number | bigint | string | PythonFloat | readonly PythonJson[] | PythonFields;

export interface PythonFields {
	readonly [key: string]: PythonJson;
}

const isList = (value: PythonJson): value is readonly PythonJson[] => Array.isArray(value);

export const isFields = <Value extends PythonJson>(value: Value | undefined): value is Extract<Value, PythonFields> =>
	value !== undefined && value !== null && value instanceof Object && !isList(value) && !(value instanceof PythonFloat);

/** Python's `value.get(key)` on a JSON value that may not be an object. */
export function fieldOf(value: Json | undefined, key: string): Json | undefined;
export function fieldOf(value: PythonJson | undefined, key: string): PythonJson | undefined;
export function fieldOf(value: PythonJson | undefined, key: string): PythonJson | undefined {
	return isFields(value) ? value[key] : undefined;
}

export interface JsonCases<Result> {
	readonly null: () => Result;
	readonly boolean: (value: boolean) => Result;
	readonly number: (value: number) => Result;
	readonly bigint: (value: bigint) => Result;
	readonly float: (value: PythonFloat) => Result;
	readonly string: (value: string) => Result;
	readonly list: (items: readonly PythonJson[]) => Result;
	readonly fields: (fields: PythonFields) => Result;
}

/** The case of `cases` for the kind of `value`. Whether a number reads as Python's int or float is the writer's choice. */
export const matchJson = <Result>(value: PythonJson, cases: JsonCases<Result>): Result => {
	if (value === null) return cases.null();

	if (isList(value)) return cases.list(value);

	if (value instanceof PythonFloat) return cases.float(value);

	switch (
		typeof value // oxlint-disable-line anti-slop/no-runtime-typeof -- core has no dependencies; this one switch tells JSON's primitives apart for every writer
	) {
		case "boolean":
			return cases.boolean(value);
		case "number":
			return cases.number(value);
		case "bigint":
			return cases.bigint(value);
		case "string":
			return cases.string(value);
		default:
			return cases.fields(value);
	}
};
