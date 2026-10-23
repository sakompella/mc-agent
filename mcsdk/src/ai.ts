export type AiJson = string | number | boolean | null | readonly AiJson[] | { readonly [key: string]: AiJson };

/**
 * Why the broker refused an image file: its path is not below the workspace, it or a directory on its way is a symlink, it does not exist,
 * it is not a regular file, it is not a PNG or JPEG, it is larger than 3 MiB, or the broker could not read it.
 */
export type ImageProblem = "outside-workspace" | "symlink" | "missing" | "not-a-file" | "not-an-image" | "too-large" | "unreadable";

export type AiError = { kind: "BadArgument" | "UnknownAlias" | "UnknownFrame" | "SpendCap" | "Busy" | "ModelError" | "ClientGone" | "Cancelled"; message: string } | { kind: "BadImage"; reason: ImageProblem; message: string };

/** An image for a model: a frame id from `core.observe`, or `{ path }`, a PNG or JPEG file in the workspace, relative to `/work` or absolute below it. */
export type ModelImage = string | { path: string };

export type AiOutcome<T> = { ok: true; value: T } | { ok: false; error: AiError };

export type GenerateArgs = { model: string; prompt: string; images?: readonly ModelImage[]; schema?: object };

export type DecisionArgs<C extends Record<string, string> = Record<string, string>> = { model: string; prompt: string; images?: readonly ModelImage[]; choices: C };

export type Decision<C extends Record<string, string> = Record<string, string>> = { choice: keyof C & string; probabilities: { [K in keyof C]: number } };

export type AiRequest = ({ kind: "llm.generate" } & GenerateArgs) | ({ kind: "decision.query" } & DecisionArgs);

export type AiAnswer = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; reason?: ImageProblem } };

const errors = { "bad-request": "BadArgument", "unknown-alias": "UnknownAlias", "unknown-frame": "UnknownFrame", "spend-cap": "SpendCap", busy: "Busy", "model-error": "ModelError", "client-gone": "ClientGone", "execution-ended": "Cancelled" } satisfies Record<string, AiError["kind"]>;

export const aiMembers = (call: (request: AiRequest) => Promise<AiAnswer>) => {
	const ask = async <T>(request: AiRequest): Promise<AiOutcome<T>> => {
		const answer = await call(request);

		if (!answer.ok) {
			if (answer.error.code === "bad-image" && answer.error.reason !== undefined) return { ok: false, error: { kind: "BadImage", reason: answer.error.reason, message: answer.error.message } };
			const kind = Object.entries(errors).find(([code]) => code === answer.error.code)?.[1] ?? "ModelError";

			return { ok: false, error: { kind, message: answer.error.message } };
		}

		// SAFETY: the broker validates model answers before returning this protocol's result.
		return { ok: true, value: answer.result as T };
	};

	return {
		llm: Object.freeze({ generate: <S extends object = never>(args: Omit<GenerateArgs, "schema"> & { schema?: S }) => ask<[S] extends [never] ? string : AiJson>({ kind: "llm.generate", ...args }) }),
		decision: Object.freeze({ query: <C extends Record<string, string>>(args: DecisionArgs<C>) => ask<Decision<C>>({ kind: "decision.query", ...args }) }),
	};
};
