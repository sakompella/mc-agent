import { type Static, Type } from "typebox";

/** What a provider says of where a request's time went, in milliseconds; a field the provider left out is null. */
export type ProviderTiming = { queueMs: number | null; promptMs: number | null; completionMs: number | null };

/** The part of a Cerebras chat completion chunk that names where the request's time went: `time_info`, in seconds. */
export const TimedChunk = Type.Object({
	id: Type.String(),
	time_info: Type.Object({ queue_time: Type.Optional(Type.Number()), prompt_time: Type.Optional(Type.Number()), completion_time: Type.Optional(Type.Number()) }),
});

/** The most timings kept at once: a call whose span never asks for its timing does not hold it for ever. */
const KEPT = 256;

const noted = new Map<string, ProviderTiming>();

const millis = (seconds: Static<typeof TimedChunk>["time_info"]["queue_time"]): number | null => (seconds === undefined ? null : Math.round(seconds * 1000));

/**
 * Keeps the `time_info` of a Cerebras chat completion chunk (`queue_time`, `prompt_time`, `completion_time`, in seconds) under the chunk's `id`, the
 * `responseId` of the answer. `TimedChunk` says which chunks have one. pi-ai passes every parsed chunk to a request's `onProviderStreamEvent`.
 */
export const noteProviderTiming = (chunk: Static<typeof TimedChunk>): void => {
	const { queue_time, prompt_time, completion_time } = chunk.time_info;

	noted.set(chunk.id, { queueMs: millis(queue_time), promptMs: millis(prompt_time), completionMs: millis(completion_time) });

	for (const oldest of noted.keys()) {
		if (noted.size <= KEPT) break;
		noted.delete(oldest);
	}
};

/** The timing the provider gave for the answer `responseId`, once: null when it gave none. */
export const takeProviderTiming = (responseId: string | undefined): ProviderTiming | null => {
	const timing = responseId === undefined ? undefined : noted.get(responseId);

	if (responseId !== undefined) noted.delete(responseId);

	return timing ?? null;
};
