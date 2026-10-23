import { type Static, Type } from "typebox";
import type { AiJson, Decision } from "../../mcsdk/src/ai.ts";

const common = { id: Type.String({ minLength: 1, maxLength: 64 }), model: Type.String({ minLength: 1, maxLength: 128 }), prompt: Type.String({ minLength: 1, maxLength: 32768 }), images: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 8 })) };

export const AI_SCHEMAS = [
	Type.Object({ ...common, kind: Type.Literal("llm.generate"), schema: Type.Optional(Type.Record(Type.String(), Type.Unknown())) }, { additionalProperties: false }),
	Type.Object({ ...common, kind: Type.Literal("decision.query"), choices: Type.Record(Type.String({ pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,63}$" }), Type.String({ minLength: 1, maxLength: 4096 }), { minProperties: 1, maxProperties: 64 }) }, { additionalProperties: false }),
] as const;

export type AiRequest = Static<(typeof AI_SCHEMAS)[number]>;

export type AiResults = { "llm.generate": AiJson; "decision.query": Decision };
