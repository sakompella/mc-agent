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
