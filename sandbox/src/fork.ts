import { Type, type Static } from "typebox";
import { Result } from "better-result";
import type { Refusal } from "./protocol.ts";
import { TOOL_NAMES } from "./tool-names.ts";
import type { AiJson } from "../../mcsdk/src/public-ai.ts";
import type { JsonSchema } from "./models/structured-output.ts";

const id = Type.String({ minLength: 1, maxLength: 64 });

export const ForkSchema = Type.Object(
	{
		id,
		kind: Type.Literal("ai.fork"),
		task: Type.String({ minLength: 1, maxLength: 16000 }),
		tools: Type.Optional(Type.Array(Type.Union(TOOL_NAMES.map((name) => Type.Literal(name))), { maxItems: 32, uniqueItems: true })),
		schema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	},
	{ additionalProperties: false },
);

export const ForkAnswerSchema = Type.Object(
	{
		id,
		kind: Type.Literal("fork.answer"),
		fork: id,
		answer: Type.Union([
			Type.Object({ ok: Type.Literal(true), value: Type.Unknown() }, { additionalProperties: false }),
			Type.Object({ ok: Type.Literal(false), error: Type.String({ maxLength: 1000 }) }, { additionalProperties: false }),
		]),
	},
	{ additionalProperties: false },
);

export type ForkTask = { fork: string; execution: string; parent: string; signal: AbortSignal; task: string; tools?: Static<typeof ForkSchema>["tools"]; schema?: JsonSchema };

type Pending = { task: ForkTask; settle: (answer: Result<AiJson, Refusal>) => void; abort: AbortController };

/** How many forks and task children may run at once, in all; a fork's caller may have 2 of them at once. */
const MAX_RUNNING = 4;

/** Host-only intake for a fork request. It never passes the caller's execution to the fork. It also holds the slots task children run in, shared with the forks. */
export const createForks = () => {
	const pending = new Map<string, Pending>();
	let handler: ((task: ForkTask) => void) | null = null;
	let children = 0;

	return {
		listen: (next: ((task: ForkTask) => void) | null): void => {
			handler = next;
		},
		start: (task: Omit<ForkTask, "signal">): Promise<Result<AiJson, Refusal>> => {
			if (handler === null) return Promise.resolve(Result.err({ code: "model-error", message: "the main conversation is not running" }));

			if (pending.size + children >= MAX_RUNNING || [...pending.values()].filter((entry) => entry.task.execution === task.execution).length >= 2)
				return Promise.resolve(Result.err({ code: "busy", message: "no free fork slot" }));

			return new Promise((settle) => {
				const abort = new AbortController();
				const request = { ...task, signal: abort.signal };
				pending.set(task.fork, { task: request, settle, abort });
				handler?.(request);
			});
		},
		/** Takes a slot for a task child's turn: the call that frees it, or null when none is free. */
		slot: (): (() => void) | null => {
			if (pending.size + children >= MAX_RUNNING) return null;
			children += 1;

			return () => {
				children -= 1;
			};
		},
		answer: (request: Static<typeof ForkAnswerSchema>): boolean => {
			const waiting = pending.get(request.fork);

			if (waiting === undefined) return false;
			pending.delete(request.fork);
			// SAFETY: the fork's answer tool sends text, or JSON it checked against the fork's schema.
			waiting.settle(request.answer.ok ? Result.ok(request.answer.value as AiJson) : Result.err({ code: "model-error", message: request.answer.error }));

			return true;
		},
		cancel: (execution: string): void => {
			for (const [id, waiting] of pending)
				if (waiting.task.execution === execution) {
					pending.delete(id);
					waiting.abort.abort();
					waiting.settle(Result.err({ code: "execution-ended", message: "the calling execution ended" }));
				}
		},
	};
};

export type Forks = ReturnType<typeof createForks>;
