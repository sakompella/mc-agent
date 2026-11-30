import type { Result } from "better-result";
import type { PlumbingError } from "./public.ts";

export type AiJson = string | number | boolean | null | readonly AiJson[] | { readonly [key: string]: AiJson };

/**
 * Why the broker refused an image file: its path is not below the workspace, it or a directory on its way is a symlink, it does not exist,
 * it is not a regular file, it is not a PNG or JPEG, it is larger than 3 MiB, or the broker could not read it.
 */
export type ImageProblem = "outside-workspace" | "symlink" | "missing" | "not-a-file" | "not-an-image" | "too-large" | "unreadable";

export type AiError =
	| { kind: "BadArgument" | "UnknownAlias" | "UnknownFrame" | "SpendCap" | "Busy" | "ModelError" | "ClientGone" | "Cancelled"; message: string }
	| { kind: "BadImage"; reason: ImageProblem; message: string };

/** An image for a model: a frame id from `core.observe`, or `{ path }`, a PNG or JPEG file in the workspace, relative to `/work` or absolute below it. A run with frames off refuses every image as `BadArgument`. */
export type ModelImage = string | { path: string };

export type AiOutcome<T> = Result<T, AiError>;

export type GenerateArgs = { model: string; prompt: string; images?: readonly ModelImage[]; schema?: object };

export type DecisionArgs<C extends Record<string, string> = Record<string, string>> = { model: string; prompt: string; images?: readonly ModelImage[]; choices: C };

export type Decision<C extends Record<string, string> = Record<string, string>> = { choice: keyof C & string; probabilities: { [K in keyof C]: number } };

/** `schema`, a JSON Schema with the rules of `generate`'s, makes the fork answer JSON that fits it instead of text. */
export type ForkArgs = { task: string; tools?: readonly string[]; schema?: object };

export type ReflexArgs = { instruction: string; model?: string; maxMs: number; signal?: AbortSignal };

export type ReflexEnd = { ended: "handed-back"; reason: string } | { ended: "expired" } | { ended: "cancelled" };

export type ReflexOutcome = Result<ReflexEnd, PlumbingError | AiError>;

/** The three AI APIs (ADR-0043), each answered as an `AiOutcome`. */
export type Ai = {
	/** One clean-context model call: text, or JSON checked against `schema`. */
	generate<S extends object = never>(args: Omit<GenerateArgs, "schema"> & { schema?: S }): Promise<AiOutcome<[S] extends [never] ? string : AiJson>>;
	/** A typed decision among `choices`: the chosen id and a probability for each. */
	decide<C extends Record<string, string>>(args: DecisionArgs<C>): Promise<AiOutcome<Decision<C>>>;
	/** A separate conversation from the main conversation's committed history. Resolves when it calls fork_answer: text, or JSON that fits `schema`. */
	fork<S extends object = never>(args: Omit<ForkArgs, "schema"> & { schema?: S }): Promise<AiOutcome<[S] extends [never] ? string : AiJson>>;
};

export type Reflex = {
	run(args: ReflexArgs): Promise<ReflexOutcome>;
};
