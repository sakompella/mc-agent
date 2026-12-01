import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SummaryRequest } from "../../../sandbox/src/compaction.ts";

export type Summary = { readonly text: string; readonly inputTokens: number; readonly outputTokens: number; readonly cached: boolean };

export type Writer = (request: SummaryRequest) => Promise<Summary>;

const RETRIES = 5;

/**
 * Claude writing summaries over the Anthropic Messages API at `baseUrl` (the main loop's `ANTHROPIC_*` settings), each answer kept in `cacheDir` by the hash of its
 * model and request, so a second export asks for none it has.
 */
export const anthropicWriter = (baseUrl: string, apiKey: string, model: string, maxTokens: number, cacheDir: string): Writer => {
	mkdirSync(cacheDir, { recursive: true });

	return async (request) => {
		const path = join(
			cacheDir,
			`${createHash("sha256")
				.update(JSON.stringify([model, maxTokens, request.system, request.prompt]))
				.digest("hex")}.json`,
		);

		if (existsSync(path)) {
			// SAFETY: the cache holds only what this writer wrote below.
			const stored = JSON.parse(readFileSync(path, "utf8")) as Omit<Summary, "cached">;

			return { ...stored, cached: true };
		}

		for (let attempt = 1; ; attempt++) {
			const response = await fetch(`${baseUrl.replace(/\/$/, "")}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
				body: JSON.stringify({ model, max_tokens: maxTokens, system: request.system, messages: [{ role: "user", content: request.prompt }] }),
			});

			if (response.ok) {
				// SAFETY: a 200 answer of the Messages API.
				const body = (await response.json()) as {
					content: { type: string; text?: string }[];
					stop_reason: string;
					usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
				};

				const text = body.content
					.flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : []))
					.join("\n")
					.trim();

				if (body.stop_reason !== "end_turn" || text.length === 0) throw new Error(`summary by ${model} ended ${body.stop_reason} with ${text.length} characters`);

				const summary = {
					text,
					inputTokens: body.usage.input_tokens + (body.usage.cache_read_input_tokens ?? 0) + (body.usage.cache_creation_input_tokens ?? 0),
					outputTokens: body.usage.output_tokens,
				};

				writeFileSync(path, JSON.stringify(summary));

				return { ...summary, cached: false };
			}

			if (attempt >= RETRIES || (response.status !== 429 && response.status < 500)) throw new Error(`summary by ${model}: HTTP ${response.status} ${await response.text()}`);
			await Bun.sleep(2 ** attempt * 1000);
		}
	};
};
