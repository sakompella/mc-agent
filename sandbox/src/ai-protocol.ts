import { type Static, Type } from "typebox";
import type { AiJson, Decision } from "../../mcsdk/src/public-ai.ts";

/** An image file in the workspace, as an AI request names it. The other kind of image is a frame id, a string. */
export const ImageFileRef = Type.Object({ path: Type.String({ minLength: 1, maxLength: 1024 }) }, { additionalProperties: false });

const common = {
	id: Type.String({ minLength: 1, maxLength: 64 }),
	model: Type.String({ minLength: 1, maxLength: 128 }),
	prompt: Type.String({ minLength: 1, maxLength: 32768 }),
	images: Type.Optional(Type.Array(Type.Union([Type.String({ minLength: 1, maxLength: 128 }), ImageFileRef]), { maxItems: 8 })),
};

export const AI_SCHEMAS = [
	Type.Object({ ...common, kind: Type.Literal("ai.generate"), schema: Type.Optional(Type.Record(Type.String(), Type.Unknown())) }, { additionalProperties: false }),
	Type.Object(
		{
			...common,
			kind: Type.Literal("ai.decide"),
			choices: Type.Record(Type.String({ pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,63}$" }), Type.String({ minLength: 1, maxLength: 4096 }), { minProperties: 1, maxProperties: 64 }),
		},
		{ additionalProperties: false },
	),
] as const;

export type AiRequest = Static<(typeof AI_SCHEMAS)[number]>;

export type AiResults = { "ai.generate": AiJson; "ai.decide": Decision };
