import { createHash } from "node:crypto";
import { fieldOf, type Json } from "@lamo/core/json";
import { pythonDumps } from "@lamo/core/python-json";
import { Predicate } from "effect";

/** The model requests the summaries make: their instructions, their keys in the cache, and how their answers read. */

export const MODEL = "gpt-6-luna";

/** A high guess, so the estimate of a call's tokens before it is made errs high. */
const CHARS_PER_TOKEN = 3;

export type Kind = "call" | "story";

const ABOUT =
	"You watch a programming agent that plays Minecraft by writing TypeScript programs against an SDK and running them with bash in a " +
	"sandbox. You get one stretch of its activity from its records: files it wrote or changed, commands and programs it ran and their " +
	"results, images it looked at, and what it said and thought. A person watching the run reads your summary instead of the code. " +
	"Write plain English with no markdown. Say what the code is meant to do and what happened, never how it is written. Use only the " +
	"evidence; do not guess at what it does not show. The stretch is one part of a longer run: do not remark on where it starts or ends.";

const INSTRUCTIONS: Readonly<Record<Kind, string>> = {
	call:
		ABOUT +
		" This stretch is a single tool call, with the agent's last thought before it. Answer with `line`: one short sentence, at most 15 " +
		"words, on what the call does, or for a file it writes, what that code is meant to do. Say how it went only when its result shows it.",
	story:
		ABOUT +
		" Tell this stretch of the run's story in one short paragraph, two to four sentences: what the agent tried, what happened and what it " +
		"learned or changed. The objective the agent was given is there for context. Answer with `paragraph`.",
};

export const FIELD: Readonly<Record<Kind, string>> = { call: "line", story: "paragraph" };

const MAX_OUTPUT_TOKENS: Readonly<Record<Kind, number>> = { call: 100, story: 500 };

/** The Responses request for a call or a story window: strict structured output (#150), thinking off. */
export const request = (kind: Kind, evidenceText: string, objective?: string) => {
	const context = objective ? `Objective:\n${objective}\n\n` : "";
	const schema = { type: "object", properties: { [FIELD[kind]]: { type: "string" } }, required: [FIELD[kind]], additionalProperties: false };

	return {
		model: MODEL,
		reasoning: { effort: "none" },
		store: false,
		max_output_tokens: MAX_OUTPUT_TOKENS[kind],
		instructions: INSTRUCTIONS[kind],
		input: [{ role: "user", content: [{ type: "input_text", text: `${context}Activity:\n${evidenceText}` }] }],
		text: { format: { type: "json_schema", name: kind, strict: true, schema } },
	} satisfies Json;
};

const LEGACY_STORY_INSTRUCTIONS =
	ABOUT +
	" Continue the story of the run with one short paragraph, two to four sentences: what the agent tried, what happened and what it " +
	"learned or changed. The previous paragraph, if any, is there for continuity; do not repeat it. Answer with `paragraph`.";

/** The request a story window had before 14b2eb1: the paragraph before it in, the objective out. */
export const legacyStoryRequest = (evidenceText: string, previous: string | undefined) => {
	const body = request("story", evidenceText);
	const context = previous ? `Previous paragraph:\n${previous}\n\n` : "";

	return { ...body, instructions: LEGACY_STORY_INSTRUCTIONS, input: [{ role: "user", content: [{ type: "input_text", text: `${context}Activity:\n${evidenceText}` }] }] } satisfies Json;
};

/** A request body for the model, as `request` builds it. */
export type ModelRequest = ReturnType<typeof request>;

export const requestKey = (body: Json): string =>
	createHash("sha256")
		.update(pythonDumps(body, { sortKeys: true }))
		.digest("hex");

/** The most tokens a call can take, over-guessed from its size. */
export const estimate = (body: ReturnType<typeof request>): number => Math.floor(pythonDumps(body).length / CHARS_PER_TOKEN) + body.max_output_tokens;

/** The text in a model's answer, which the schema shapes. */
export const answerText = (kind: Kind, answer: Json): string | undefined => {
	const text = fieldOf(answer, FIELD[kind]);

	return Predicate.isString(text) ? text : undefined;
};
