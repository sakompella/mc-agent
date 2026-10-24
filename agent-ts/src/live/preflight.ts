import { type ClaudeEndpoint, HAIKU_5_5, type ModelSpec, SONNET_LOW, thinkingFields } from "../../../sandbox/src/models/claude.ts";
import { type InstinctBackend, mindSpec, type MovementBackend, movementSpec } from "./episode.ts";

/** The exit code of `--preflight` when a model refused for now (429 or 529): EX_TEMPFAIL, try again later. */
export const PREFLIGHT_RATE_LIMITED = 75;

/**
 * The Claude models a run calls, each once: the mind, movement (careful, and its review of cruise), the GUI controller and, with the Haiku
 * stand-in, instinct. The Decider's services are paid and have their own limits, so they are not asked.
 */
export function claudeModels(mind: string, movement: MovementBackend, instinct: InstinctBackend): ModelSpec[] {
	const specs = [mindSpec(mind), movementSpec(movement), SONNET_LOW, ...(instinct === "haiku" ? [HAIKU_5_5] : [])];

	return specs.filter((spec, i) => specs.findIndex((other) => other.id === spec.id) === i);
}

/** What one model answered the preflight request: its HTTP status, or null with the error when no answer came. */
export type PreflightAnswer = { model: string; status: number | null; error: string | null };

/** One smallest request to each model, all at once, as the run's own calls would make it. */
export async function preflight(endpoint: ClaudeEndpoint, specs: readonly ModelSpec[], send: typeof globalThis.fetch = globalThis.fetch): Promise<PreflightAnswer[]> {
	const ask = async (spec: ModelSpec): Promise<PreflightAnswer> => {
		const body = { model: spec.id, max_tokens: 16, messages: [{ role: "user", content: "Say ok." }], ...thinkingFields(spec.thinking) };

		try {
			const response = await send(`${endpoint.baseUrl.replace(/\/+$/u, "")}/v1/messages`, {
				method: "POST",
				headers: { "x-api-key": endpoint.apiKey, Authorization: `Bearer ${endpoint.apiKey}`, "anthropic-version": "2023-06-01", "content-type": "application/json" },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(30_000),
			});

			await response.arrayBuffer();

			return { model: spec.id, status: response.status, error: null };
		} catch (error) {
			return { model: spec.id, status: null, error: String(error) };
		}
	};

	return Promise.all(specs.map(ask));
}

/** The exit code for the answers: 0 when every model answered 2xx, `PREFLIGHT_RATE_LIMITED` when one refused for now, else 1. */
export function preflightExitCode(answers: readonly PreflightAnswer[]): number {
	if (answers.every(({ status }) => status !== null && status >= 200 && status < 300)) return 0;

	return answers.some(({ status }) => status === 429 || status === 529) ? PREFLIGHT_RATE_LIMITED : 1;
}
