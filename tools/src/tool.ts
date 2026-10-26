import { dirname, resolve } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Predicate, Schema } from "effect";
import type { ConfigInvalid } from "./site.ts";

/** The checkout `tools/src/` sits in. */
export const CHECKOUT = resolve(dirname(import.meta.path), "..", "..");

/** A tool that stopped on purpose: it says what to fix and exits 1. */
export class ToolFailed extends Schema.TaggedError<ToolFailed>()("ToolFailed", {
	tool: Schema.String,
	reason: Schema.String,
}) {
	override get message(): string {
		return `${this.tool}: ${this.reason}`;
	}
}

export const fail = (tool: string, reason: string): ToolFailed => new ToolFailed({ tool, reason });

const stops = <E extends { readonly _tag: string }>(error: E): error is Extract<E, ToolFailed | ConfigInvalid> => Predicate.isTagged(error, "ToolFailed") || Predicate.isTagged(error, "ConfigInvalid");

/** Runs a tool on Bun. A `ToolFailed` or `ConfigInvalid` prints its message and sets exit code 1; any other error ends the process as it is. */
export const runTool = <E extends { readonly _tag: string }>(program: Effect.Effect<void, E, BunServices.BunServices>): void =>
	program.pipe(
		Effect.catchIf(stops, (error) => Console.error(error.message).pipe(Effect.andThen(Effect.sync(() => void (process.exitCode = 1))))),
		Effect.provide(BunServices.layer),
		BunRuntime.runMain,
	);
