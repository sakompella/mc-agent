import type { JsonValue } from "@earendil-works/chord";
import { Result } from "better-result";

/** A bridge answer read whole. */
export type Answer = { status: number; ok: boolean; headers: Headers; body: Uint8Array };

/** The body of `answer` as JSON. */
// SAFETY: a body that parses is JSON data; each caller checks its shape.
export const jsonOf = (answer: Answer): Result<JsonValue, unknown> => Result.try(() => JSON.parse(new TextDecoder().decode(answer.body)) as JsonValue);
