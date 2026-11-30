import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type ClassifierApi,
	type ClassifierModel,
	type ClassifierResult,
	createAssistantMessageEventStream,
	type Model,
	type Provider,
} from "@earendil-works/pi-ai";
import { isPaid } from "./models/prices.ts";

/**
 * The run's whole spend, in US dollars at the prices the models' usage is priced at: what every model call has cost once it settled, and the
 * calls still in flight, each held at the larger of its answer's longest cost and the dearest call settled so far, which stands for its input.
 * `begin` admits a call only if what is spent, what is held and its own hold fit under the cap.
 */
export type RunSpend = {
	readonly capUsd: number;
	spentUsd(): number;
	/** The settle function of an admitted call, which takes what it cost; null when it does not fit, which also marks the cap reached. */
	begin(reserveUsd: number): ((costUsd: number) => void) | null;
	/** Whether a call was refused or the spend reached the cap. */
	isCapped(): boolean;
	/** Resolves once the cap is reached. */
	readonly capped: Promise<void>;
};

export const createRunSpend = (capUsd: number): RunSpend => {
	let spent = 0;
	let reserved = 0;
	let dearest = 0;
	let reached = false;
	const capped = Promise.withResolvers<void>();

	const reach = (): void => {
		reached = true;
		capped.resolve();
	};

	return {
		capUsd,
		spentUsd: () => spent,
		isCapped: () => reached,
		capped: capped.promise,
		begin: (reserveUsd) => {
			const hold = Math.max(reserveUsd, dearest);

			if (spent + reserved + hold > capUsd) {
				reach();

				return null;
			}

			reserved += hold;

			return (costUsd) => {
				reserved -= hold;
				spent += costUsd;
				dearest = Math.max(dearest, costUsd);

				if (spent >= capUsd) reach();
			};
		},
	};
};

export const SPEND_CAP_MESSAGE = "the run's spend cap was reached, so this model call was not sent";

/** The most a model's answer of `maxTokens` can cost: its tokens at the highest output rate of the model's price tiers. */
export const answerReserveUsd = (model: Model<Api>, maxTokens: number | undefined): number =>
	((maxTokens ?? model.maxTokens) * Math.max(model.cost.output, ...(model.cost.tiers ?? []).map((tier) => tier.output))) / 1_000_000;

const NO_USAGE: AssistantMessage["usage"] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

const refusedStream = (model: Model<Api>): AssistantMessageEventStream => {
	const stream = createAssistantMessageEventStream();
	stream.push({
		type: "error",
		reason: "error",
		error: { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, usage: NO_USAGE, stopReason: "error", errorMessage: SPEND_CAP_MESSAGE, timestamp: Date.now() },
	});

	return stream;
};

const refusedClassification = (model: ClassifierModel<ClassifierApi>): ClassifierResult => ({
	api: model.api,
	provider: model.provider,
	model: model.id,
	answers: {},
	stopReason: "error",
	errorMessage: SPEND_CAP_MESSAGE,
	timestamp: Date.now(),
});

/**
 * `provider` whose every call of a paid model counts against `spend`: refused, as an error answer that costs nothing, when it does not fit, otherwise
 * charged what its usage says it cost when it settles. Chat calls reserve their answer limit at the model's output price; decisions have no answer to reserve.
 * A call of a model priced at 0 is sent as it is.
 */
export const meteredBy = (provider: Provider, spend: RunSpend): Provider => {
	const chat = (model: Model<Api>, maxTokens: number | undefined, send: () => AssistantMessageEventStream): AssistantMessageEventStream => {
		if (!isPaid(model.cost)) return send();
		const settle = spend.begin(answerReserveUsd(model, maxTokens));

		if (settle === null) return refusedStream(model);
		const stream = send();

		void stream.result().then(
			(message) => settle(message.usage.cost.total),
			() => settle(0),
		);

		return stream;
	};

	const metered: Provider = {
		...provider,
		stream: (model, context, options) => chat(model, options?.maxTokens, () => provider.stream(model, context, options)),
		streamSimple: (model, context, options) => chat(model, options?.maxTokens, () => provider.streamSimple(model, context, options)),
	};

	const classify = provider.classify;

	if (classify !== undefined)
		metered.classify = async (model, context, options) => {
			if (!isPaid(model.cost)) return classify.call(provider, model, context, options);
			const settle = spend.begin(0);

			if (settle === null) return refusedClassification(model);
			const result = await classify.call(provider, model, context, options);

			settle(result.usage?.cost.total ?? 0);

			return result;
		};

	return metered;
};
