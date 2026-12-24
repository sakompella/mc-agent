import { join } from "node:path";
import { Result } from "better-result";
import { Value } from "typebox/value";
import type { Models, Model, Api, ClassifierModel, ClassifierApi, ImageContent, StreamOptions, Usage } from "@earendil-works/pi-ai";
import type { Observation } from "../../mcsdk/src/public.ts";
import type { AiRequest, AiResults } from "./ai-protocol.ts";
import { writeBlob } from "./blobs.ts";
import { FRAMES_OFF_MESSAGE } from "./frames.ts";
import { type FrameSetting, frameFormatOf, modelImage } from "./frame-format.ts";
import type { Images } from "./images.ts";
import { scrub as scrubSecret } from "./models/wire.ts";
import type { Refusal } from "./protocol.ts";
import { type JsonSchema, structuredOutput } from "./models/structured-output.ts";
import { NO_CALL_DEADLINE_MS, type RateLimits } from "./rate-limits.ts";
import type { Json } from "./trace.ts";

/** `priced` is whether the model has a price, its list price or the AI config's; what a call of one without costs is recorded as unknown, null. */
export type ModelAlias = { route: string; model: string; effort?: "low" | "medium" | "high" | "max"; priced: boolean } & (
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
	callsPerRun?: number;
	callsPerExecution?: number;
	attemptMs?: number;
	/** False for a run with frames off: a call that names an image is refused before any is resolved. On unless false. */
	frames?: boolean;
	/** The run's `frame_format` and `frame_quality` where its spec sets them: the format of the images each call sends (`frameFormatOf`). */
	frameFormat?: FrameSetting;
};

export type AiResult = { result: Result<AiResults[keyof AiResults], Refusal>; attrs: Record<string, Json> };

/** The run's model calls in flight, per run and per execution. A configuration may lower them, never raise them. */
export const AI_LIMITS = { callsPerRun: 4, callsPerExecution: 2 } as const;

type Attrs = AiResult["attrs"];

type Answer = Result<AiResults[keyof AiResults], Refusal>;

type GenerateRequest = Extract<AiRequest, { kind: "ai.generate" }>;

type DecideRequest = Extract<AiRequest, { kind: "ai.decide" }>;

/** What a call needs once its request is checked: the alias, the answer schema's payload hook and the resolved images. */
type Prepared = { alias: ModelAlias; onPayload: StreamOptions["onPayload"]; images: ImageContent[] };

/** One admitted call's cancellation, the run's fetch for it, and how it records what it sent, cost and got back. */
type Exchange = {
	signal: AbortSignal;
	images: ImageContent[];
	send: ReturnType<RateLimits["fetchAs"]>;
	attrs: Attrs;
	charge: (usage: Usage) => void;
	scrub: (text: string) => string;
	blob: (body: string) => string;
};

const refusal = (code: Refusal["code"], message: string): Refusal => ({ code, message });

const EXECUTION_ENDED = refusal("execution-ended", "the calling execution ended");

const NO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

const answerFormatOf = (request: AiRequest, alias: ModelAlias): Result<StreamOptions["onPayload"], Refusal> => {
	// SAFETY: the broker parsed the request from one JSON line, so its schema is JSON.
	const answerFormat = request.kind === "ai.generate" && request.schema !== undefined ? structuredOutput(alias.target.api, request.schema as JsonSchema) : Result.ok(undefined);

	if (answerFormat.isErr())
		return Result.err({ code: "bad-request", message: `the schema at /schema${answerFormat.error.pointer}: ${answerFormat.error.message}`, field: `/schema${answerFormat.error.pointer}` });

	return Result.ok(answerFormat.value);
};

/** True when the decision's probabilities name exactly the request's choices, each in [0, 1], summing to 1 within rounding. */
const probabilitiesFit = (choices: DecideRequest["choices"], choice: string, probabilities: Record<string, number>): boolean => {
	const keys = Object.keys(choices);

	return (
		Object.hasOwn(choices, choice) &&
		Object.keys(probabilities).length === keys.length &&
		keys.every((key) => Object.hasOwn(probabilities, key) && Number.isFinite(probabilities[key]) && probabilities[key]! >= 0 && probabilities[key]! <= 1) &&
		Math.abs(Object.values(probabilities).reduce((sum, p) => sum + p, 0) - 1) <= 0.002
	);
};

const generate = async (models: Models, target: Model<Api>, request: GenerateRequest, onPayload: StreamOptions["onPayload"], exchange: Exchange): Promise<Answer> => {
	const { attrs, images } = exchange;

	const answer = await models.completeSimple(
		target,
		{ messages: [{ role: "user", content: [{ type: "text", text: request.prompt }, ...images], timestamp: Date.now() }] },
		{ signal: exchange.signal, fetch: exchange.send, maxTokens: 4096, maxRetries: 0, maxRetryDelayMs: 2000, timeoutMs: NO_CALL_DEADLINE_MS, onPayload },
	);

	const usage = answer.usage;

	attrs.tokens = { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, reasoning: usage.reasoning ?? null };
	exchange.charge(usage);

	if (answer.stopReason === "error" || answer.stopReason === "aborted") return Result.err(refusal("model-error", "the model call failed"));

	const text = exchange.scrub(
		answer.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join(""),
	);

	attrs.answerBlob = exchange.blob(text);

	if (request.schema === undefined) return Result.ok(text);
	const parsed: Json = JSON.parse(text);

	if (!Value.Check(request.schema, parsed)) return Result.err(refusal("model-error", "the answer does not fit the requested schema"));

	return Result.ok(parsed);
};

const decide = async (models: Models, target: ClassifierModel<ClassifierApi>, request: DecideRequest, exchange: Exchange): Promise<Answer> => {
	const { attrs } = exchange;

	const answer = await models.classify(
		target,
		{ state: { prompt: request.prompt }, images: exchange.images, questions: { decision: { type: "choice", instructions: request.prompt, criteria: request.choices } } },
		{ signal: exchange.signal, fetch: exchange.send, maxRetries: 0, timeoutMs: NO_CALL_DEADLINE_MS },
	);

	const usage = answer.usage ?? NO_USAGE;

	attrs.tokens = { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite };
	exchange.charge(usage);
	const chosen = answer.answers.decision;

	if (answer.stopReason === "error" || chosen?.type !== "choice") return Result.err(refusal("model-error", "the decision model call failed"));

	if (!probabilitiesFit(request.choices, chosen.choice, chosen.probabilities)) return Result.err(refusal("model-error", "the decision probabilities do not fit the choices"));
	const value = { choice: chosen.choice, probabilities: chosen.probabilities };

	attrs.answerBlob = exchange.blob(JSON.stringify(value));

	return Result.ok(value);
};

const answer = (models: Models, request: AiRequest, prepared: Prepared, exchange: Exchange): Promise<Answer> => {
	const { alias } = prepared;

	if (request.kind === "ai.generate" && alias.kind === "llm") return generate(models, alias.target, request, prepared.onPayload, exchange);

	if (request.kind === "ai.decide" && alias.kind === "decision") return decide(models, alias.target, request, exchange);

	return Promise.resolve(Result.err(refusal("bad-request", "the alias does not support this AI API")));
};

export const createAi = (options: AiOptions) => {
	const executions = new Map<string, number>();
	let inFlight = 0;
	const spentBy = new Map<string, number | null>();
	const scrub = (text: string): string => (options.secrets ?? []).reduce(scrubSecret, text);
	const blob = (body: string): string => writeBlob(join(options.records, "blobs"), scrub(body));

	const observe = (observation: Observation): void => {
		if (observation.png !== undefined) blob(observation.png);
	};

	const slotFree = (execution: string): boolean =>
		inFlight < (options.callsPerRun ?? AI_LIMITS.callsPerRun) && (executions.get(execution) ?? 0) < (options.callsPerExecution ?? AI_LIMITS.callsPerExecution);

	const resolveImages = async (refs: NonNullable<AiRequest["images"]>): Promise<Result<ImageContent[], Refusal>> => {
		const images: ImageContent[] = [];

		for (const [index, ref] of refs.entries()) {
			const image = await options.images.resolve(ref);

			if (image.isErr()) return Result.err({ ...image.error, field: `/images/${index}` });
			images.push({ type: "image", ...(await modelImage(image.value, frameFormatOf(options.frameFormat))) });
		}

		return Result.ok(images);
	};

	const prepare = async (request: AiRequest, attrs: Attrs): Promise<Result<Prepared, Refusal>> => {
		if (options.frames === false && (request.images ?? []).length > 0) return Result.err({ code: "frames-off", message: FRAMES_OFF_MESSAGE, field: "/images" });

		const alias = Object.hasOwn(options.aliases, request.model) ? options.aliases[request.model] : undefined;

		if (alias === undefined) return Result.err(refusal("unknown-alias", "no model has this alias"));
		attrs.model = scrub(alias.model);
		attrs.route = scrub(alias.route);

		if ((request.kind === "ai.generate") !== (alias.kind === "llm")) return Result.err(refusal("bad-request", "the alias does not support this AI API"));

		if ((request.images ?? []).length > 0 && !alias.target.input.includes("image")) return Result.err({ code: "bad-request", message: "the alias's model takes no image input", field: "/images" });
		const onPayload = answerFormatOf(request, alias);

		if (onPayload.isErr()) return Result.err(onPayload.error);
		const images = await resolveImages(request.images ?? []);

		if (images.isErr()) return Result.err(images.error);

		return Result.ok({ alias, onPayload: onPayload.value, images: images.value });
	};

	/** Makes one model call for `execution`. `ended` aborts when the execution ends: a call in flight then is cancelled and refused as `execution-ended`. */
	const call = async (request: AiRequest, execution: string, ended: AbortSignal): Promise<AiResult> => {
		const attrs: Attrs = { alias: scrub(request.model) };

		const refuseWith = (refused: Refusal): AiResult => {
			attrs.code = refused.code;

			if (refused.reason !== undefined) attrs.reason = refused.reason;

			return { result: Result.err(refused), attrs };
		};

		const prepared = await prepare(request, attrs);

		if (prepared.isErr()) return refuseWith(prepared.error);
		const { alias, images } = prepared.value;

		if (!slotFree(execution)) return refuseWith(refusal("busy", "the run or execution has no free model call slot"));
		inFlight++;
		executions.set(execution, (executions.get(execution) ?? 0) + 1);
		const start = performance.now();
		const statuses: number[] = [];

		const charge = (usage: Usage): void => {
			const cost = alias.priced ? usage.cost.total : null;
			const before = spentBy.has(execution) ? (spentBy.get(execution) ?? null) : 0;

			attrs.cost = cost;
			spentBy.set(execution, cost === null || before === null ? null : before + cost);
		};

		const send = options.fetchAs(request.model, { statuses, attemptMs: options.attemptMs ?? 60_000 });

		attrs.httpStatuses = statuses;
		attrs.tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		attrs.cost = 0;

		try {
			attrs.requestBlob = blob(JSON.stringify(request));
			attrs.imageBlobs = images.map((image) => blob(image.data));
			const result = await answer(options.models, request, prepared.value, { signal: ended, images, send, attrs, charge, scrub, blob });

			return result.isErr() ? refuseWith(ended.aborted ? EXECUTION_ENDED : result.error) : { result, attrs };
		} catch {
			return refuseWith(ended.aborted ? EXECUTION_ENDED : refusal("model-error", "the model call or answer validation failed"));
		} finally {
			attrs.latencyMs = performance.now() - start;
			inFlight--;
			executions.set(execution, (executions.get(execution) ?? 1) - 1);
		}
	};

	/** What the model calls of `execution` cost, in US dollars, as far as they have settled; null when one of them cost an unknown amount. */
	const spentOn = (execution: string): number | null => (spentBy.has(execution) ? (spentBy.get(execution) ?? null) : 0);

	const reserveFork = (execution: string): Result<() => void, Refusal> => {
		if (!slotFree(execution)) return Result.err({ code: "busy", message: "the run or execution has no free model call slot" });
		inFlight++;
		executions.set(execution, (executions.get(execution) ?? 0) + 1);

		return Result.ok(() => {
			inFlight--;
			executions.set(execution, (executions.get(execution) ?? 1) - 1);
		});
	};

	return { observe, call, spentOn, reserveFork };
};

export type Ai = ReturnType<typeof createAi>;
