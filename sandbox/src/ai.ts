import { join } from "node:path";
import { Result } from "better-result";
import { Value } from "typebox/value";
import type { Models, Model, Api, ClassifierModel, ClassifierApi, ImageContent, Usage } from "@earendil-works/pi-ai";
import type { Observation } from "../../mcsdk/src/public.ts";
import type { AiRequest, AiResults } from "./ai-protocol.ts";
import { writeBlob } from "./blobs.ts";
import { FRAMES_OFF_MESSAGE } from "./frames.ts";
import { type FrameSetting, frameFormatFor, modelImage } from "./frame-format.ts";
import type { Images } from "./images.ts";
import { scrub as scrubSecret } from "./models/wire.ts";
import type { Refusal } from "./protocol.ts";
import { takeProviderTiming } from "./provider-timing.ts";
import { type JsonSchema, structuredOutput } from "./models/structured-output.ts";
import { NO_CALL_DEADLINE_MS, type RateLimits } from "./rate-limits.ts";
import type { RunSpend } from "./spend.ts";
import type { Json } from "./trace.ts";

export type ModelAlias = { route: string; model: string; effort?: "low" | "medium" | "high" | "max"; paid: boolean } & (
	| { kind: "llm"; target: Model<Api> }
	| { kind: "decision"; target: ClassifierModel<ClassifierApi> }
);

/**
 * `fetchAs` is the run's fetch for one model call of a service (`RateLimits` in `rate-limits.ts`), which waits out refusals with the run paused.
 * Each attempt has `attemptMs` (default 60 s) for headers, then the same deadline to finish the body; waits between attempts do not count.
 */
export type AiOptions = {
	aliases: Readonly<Record<string, ModelAlias>>;
	models: Models;
	images: Images;
	records: string;
	fetchAs: RateLimits["fetchAs"];
	secrets?: readonly string[];
	/** The SDK calls' own cap: `AI_LIMITS.spendUsd` unless given. The run's whole cap is `spend`. */
	spendUsd?: number;
	spend?: RunSpend;
	callsPerRun?: number;
	callsPerExecution?: number;
	attemptMs?: number;
	/** False for a run with frames off: a call that names an image is refused before any is resolved. On unless false. */
	frames?: boolean;
	/** The run's `frame_format` and `frame_quality` where its spec sets them: the format of the images each call sends in place of its alias's route's (`frameFormatFor`). */
	frameFormat?: FrameSetting;
};

export type AiResult = { result: Result<AiResults[keyof AiResults], Refusal>; attrs: Record<string, Json> };

/** The run's paid spend cap and model calls in flight, per run and per execution. A configuration may lower them, never raise the call limits. */
export const AI_LIMITS = { spendUsd: 5, callsPerRun: 4, callsPerExecution: 2 } as const;

export const createAi = (options: AiOptions) => {
	const executions = new Map<string, number>();
	let inFlight = 0;
	let spend = 0;
	const spentBy = new Map<string, number>();
	let paidInFlight = false;
	const scrub = (text: string): string => (options.secrets ?? []).reduce(scrubSecret, text);
	const blob = (body: string): string => writeBlob(join(options.records, "blobs"), scrub(body));

	const observe = (observation: Observation): void => {
		if (observation.png !== undefined) blob(observation.png);
	};

	const call = async (request: AiRequest, execution: string): Promise<AiResult> => {
		const attrs: AiResult["attrs"] = { alias: scrub(request.model) };

		const refuse = (code: Refusal["code"], message: string): AiResult => refuseWith({ code, message });

		const refuseWith = (refusal: Refusal): AiResult => {
			attrs.code = refusal.code;

			if (refusal.reason !== undefined) attrs.reason = refusal.reason;

			return { result: Result.err(refusal), attrs };
		};

		if (options.frames === false && (request.images ?? []).length > 0) return refuseWith({ code: "frames-off", message: FRAMES_OFF_MESSAGE, field: "/images" });

		const alias = Object.hasOwn(options.aliases, request.model) ? options.aliases[request.model] : undefined;

		if (alias === undefined) return refuse("unknown-alias", "no model has this alias");
		attrs.model = scrub(alias.model);
		attrs.route = scrub(alias.route);

		if ((request.kind === "ai.generate") !== (alias.kind === "llm")) return refuse("bad-request", "the alias does not support this AI API");
		// SAFETY: the broker parsed the request from one JSON line, so its schema is JSON.
		const answerFormat = request.kind === "ai.generate" && request.schema !== undefined ? structuredOutput(alias.target.api, request.schema as JsonSchema) : Result.ok(undefined);

		if (answerFormat.isErr())
			return refuseWith({ code: "bad-request", message: `the schema at /schema${answerFormat.error.pointer}: ${answerFormat.error.message}`, field: `/schema${answerFormat.error.pointer}` });
		const images: ImageContent[] = [];

		for (const [index, ref] of (request.images ?? []).entries()) {
			const image = await options.images.resolve(ref);

			if (image.isErr()) return refuseWith({ ...image.error, field: `/images/${index}` });
			images.push({ type: "image", ...(await modelImage(image.value, frameFormatFor(alias.route, options.frameFormat))) });
		}

		if (alias.paid && paidInFlight) return refuse("busy", "a paid call is settling the run spend");

		if (alias.paid && (spend >= (options.spendUsd ?? AI_LIMITS.spendUsd) || options.spend?.isCapped() === true)) return refuse("spend-cap", "the run's paid model spend cap was reached");
		const active = executions.get(execution) ?? 0;

		if (inFlight >= (options.callsPerRun ?? AI_LIMITS.callsPerRun) || active >= (options.callsPerExecution ?? AI_LIMITS.callsPerExecution))
			return refuse("busy", "the run or execution has no free model call slot");
		inFlight++;

		if (alias.paid) paidInFlight = true;
		executions.set(execution, active + 1);
		const start = performance.now();
		const statuses: number[] = [];

		const charge = (cost: number): void => {
			attrs.cost = cost;
			spend += cost;
			spentBy.set(execution, (spentBy.get(execution) ?? 0) + cost);
		};

		const send = options.fetchAs(request.model, { statuses, attemptMs: options.attemptMs ?? 60_000 });

		attrs.httpStatuses = statuses;
		attrs.tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		attrs.cost = 0;

		try {
			attrs.requestBlob = blob(JSON.stringify(request));
			attrs.imageBlobs = images.map((image) => blob(image.data));
			let value: AiResults[keyof AiResults];
			let usage: Usage;

			if (request.kind === "ai.generate" && alias.kind === "llm") {
				const schema = request.schema;

				const answer = await options.models.completeSimple(
					alias.target,
					{ messages: [{ role: "user", content: [{ type: "text", text: request.prompt }, ...images], timestamp: Date.now() }] },
					{ fetch: send, maxTokens: 4096, maxRetries: 0, maxRetryDelayMs: 2000, timeoutMs: NO_CALL_DEADLINE_MS, onPayload: answerFormat.value },
				);

				usage = answer.usage;
				attrs.tokens = { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, reasoning: usage.reasoning ?? null };
				attrs.providerTiming = takeProviderTiming(answer.responseId);
				charge(alias.paid ? usage.cost.total : 0);

				if (answer.stopReason === "error" || answer.stopReason === "aborted") return refuse("model-error", "the model call failed");

				const text = scrub(
					answer.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join(""),
				);

				attrs.answerBlob = blob(text);

				if (schema === undefined) value = text;
				else {
					const parsed: Json = JSON.parse(text);

					if (!Value.Check(schema, parsed)) return refuse("model-error", "the answer does not fit the requested schema");
					value = parsed;
				}
			} else if (request.kind === "ai.decide" && alias.kind === "decision") {
				const answer = await options.models.classify(
					alias.target,
					{ state: { prompt: request.prompt }, images, questions: { decision: { type: "choice", instructions: request.prompt, criteria: request.choices } } },
					{ fetch: send, maxRetries: 0, timeoutMs: NO_CALL_DEADLINE_MS },
				);

				usage = answer.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
				attrs.tokens = { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite };
				charge(alias.paid ? usage.cost.total : 0);
				const chosen = answer.answers.decision;

				if (answer.stopReason === "error" || chosen?.type !== "choice") return refuse("model-error", "the decision model call failed");
				const keys = Object.keys(request.choices);
				const probabilities = chosen.probabilities;

				if (
					!Object.hasOwn(request.choices, chosen.choice) ||
					Object.keys(probabilities).length !== keys.length ||
					keys.some((key) => !Object.hasOwn(probabilities, key) || !Number.isFinite(probabilities[key]) || probabilities[key]! < 0 || probabilities[key]! > 1) ||
					Math.abs(Object.values(probabilities).reduce((sum, p) => sum + p, 0) - 1) > 0.002
				)
					return refuse("model-error", "the decision probabilities do not fit the choices");
				value = { choice: chosen.choice, probabilities };
				attrs.answerBlob = blob(JSON.stringify(value));
			} else return refuse("bad-request", "the alias does not support this AI API");

			return { result: Result.ok(value), attrs };
		} catch {
			return refuse("model-error", "the model call or answer validation failed");
		} finally {
			attrs.latencyMs = performance.now() - start;
			inFlight--;

			if (alias.paid) paidInFlight = false;
			executions.set(execution, (executions.get(execution) ?? 1) - 1);
		}
	};

	/** What the paid model calls of `execution` cost, in US dollars, as far as they have settled. */
	const spentOn = (execution: string): number => spentBy.get(execution) ?? 0;

	const reserveFork = (execution: string): Result<() => void, Refusal> => {
		const active = executions.get(execution) ?? 0;

		if (inFlight >= (options.callsPerRun ?? AI_LIMITS.callsPerRun) || active >= (options.callsPerExecution ?? AI_LIMITS.callsPerExecution))
			return Result.err({ code: "busy", message: "the run or execution has no free model call slot" });
		inFlight++;
		executions.set(execution, active + 1);

		return Result.ok(() => {
			inFlight--;
			executions.set(execution, (executions.get(execution) ?? 1) - 1);
		});
	};

	return { observe, call, spentOn, reserveFork };
};

export type Ai = ReturnType<typeof createAi>;
