import { Err, Ok } from "better-result";
import type { inspect, InspectOptions } from "node:util";

const custom = Symbol.for("nodejs.util.inspect.custom");

Object.defineProperty(Ok.prototype, custom, {
	value(this: Ok<unknown>, _depth: number, options: InspectOptions, show: typeof inspect): string {
		return `Ok(${show(this.value, { ...options, breakLength: Infinity })})`;
	},
});

Object.defineProperty(Err.prototype, custom, {
	value(this: Err<unknown, unknown>, _depth: number, options: InspectOptions, show: typeof inspect): string {
		return `Err(${show(this.error, { ...options, breakLength: Infinity })})`;
	},
});

/** What the `.value` message needs of an error: a plumbing error has a kind and a message, and an error of a program's own may have neither. */
interface NamedError {
	readonly kind?: string;
	readonly message?: string;
}

/** What an `Err`'s error is called in the message of the `.value` access: its kind and message when it has them. */
const named = (error: NamedError | null | undefined): string => {
	const kind = error?.kind;
	const message = error?.message;

	if (kind === undefined) return message ?? JSON.stringify(error);

	return message === undefined ? kind : `${kind}: ${message}`;
};

/** An `Ok` has a `value` and an `Err` has an `error`. Reading `value` of an `Err` is a mistake the compiler would have caught, and in a program it would be `undefined` and fail somewhere else, so it throws here, naming the error. */
Object.defineProperty(Err.prototype, "value", {
	get(this: Err<unknown, NamedError | null | undefined>): never {
		throw new TypeError(`this result is an Err (${named(this.error)}), which has no value: check result.isOk() before reading .value, or read .error`);
	},
});
