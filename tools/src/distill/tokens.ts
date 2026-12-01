import { join } from "node:path";
import type { CookbookMessage } from "./protocol.ts";

/** Inkling's token counts, from `training/tokens.py` in the training project's own Python, one request at a time. */
export type Tokens = {
	/** The tokens of each message alone, and of an empty prompt: a prompt's tokens are `base` plus its messages' (TMLv0 frames each message on its own). */
	messages(messages: readonly CookbookMessage[]): Promise<{ readonly base: number; readonly counts: readonly number[] }>;
	/** A supervised example's tokens, and how many of them it trains on. */
	example(messages: readonly CookbookMessage[]): Promise<{ readonly tokens: number; readonly weighted: number }>;
	close(): void;
};

/** Starts the counter with `uv run` in `training`, the training project's directory. */
export const openTokens = (training: string): Tokens => {
	const child = Bun.spawn(["uv", "run", "--project", training, "--quiet", "python", join(training, "tokens.py")], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	let queue = Promise.resolve();

	const line = async (): Promise<string> => {
		for (;;) {
			const end = buffered.indexOf("\n");

			if (end >= 0) {
				const text = buffered.slice(0, end);

				buffered = buffered.slice(end + 1);

				return text;
			}

			const chunk = await reader.read();

			if (chunk.done) throw new Error("training/tokens.py ended");
			buffered += decoder.decode(chunk.value, { stream: true });
		}
	};

	const ask = <T>(request: { readonly op: "messages" | "example"; readonly messages: readonly CookbookMessage[] }): Promise<T> => {
		const answer = queue.then(async () => {
			child.stdin.write(`${JSON.stringify(request)}\n`);
			await child.stdin.flush();

			// SAFETY: tokens.py answers each request with one JSON line of the shape its op names.
			return JSON.parse(await line()) as T;
		});

		queue = answer.then(
			() => undefined,
			() => undefined,
		);

		return answer;
	};

	return {
		messages: (messages) => ask({ op: "messages", messages }),
		example: (messages) => ask({ op: "example", messages }),
		close: () => {
			void child.stdin.end();
		},
	};
};
