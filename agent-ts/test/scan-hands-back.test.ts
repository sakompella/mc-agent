import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Result } from "better-result";
import { degrees, type MotorIntent } from "../src/domain.ts";
import { text } from "../src/ids.ts";
import { type ControlPacket, type ControlPolicy, DecisionError, type PolicyResult } from "../src/policy/policy.ts";
import { scanHandsBack } from "../src/policy/scan-hands-back.ts";

const packet = (instruction: string): ControlPacket => ({ image: { sha256: "abc", bytes: 1 }, ageMs: 40, instruction, input: { running: null, remainingMs: null }, outcomes: [], screen: "game", damage: null, mindActions: [], heightGrid: null, crosshair: null, entities: null });

const LIMIT = 360;

const intentOf = (kind: "look" | "move" | "drive" | "stop", yaw: number): MotorIntent => {
	switch (kind) {
		case "look":
			return { kind, yaw: degrees(yaw), pitch: degrees(0), overMs: 0 };
		case "move":
			return { kind, direction: "forward", gait: "walk", jump: false, duration: 500 };
		case "drive":
			return { kind, direction: "forward", gait: "walk", jump: false };
		case "stop":
			return { kind };
	}
};

/** A controller that answers the intents it is given, in order. */
const scripted = (intents: MotorIntent[]): ControlPolicy => ({
	async propose() {
		const intent = intents.shift();

		if (intent === undefined) return Result.err(new DecisionError({ why: "transport", message: "the script ran out" }));

		return Result.ok<PolicyResult, DecisionError>({ kind: "act", proposal: { intent, stopWhen: [], reason: text("test", 60) }, confidence: null, usage: null });
	},
});

const answers = async (policy: ControlPolicy, instructions: readonly string[]) => {
	const out: string[] = [];

	for (const instruction of instructions) {
		const result = await policy.propose(packet(instruction), new AbortController().signal);
		out.push(result.isErr() ? "error" : result.value.kind === "act" ? result.value.proposal.intent.kind : result.value.kind);
	}

	return out;
};

describe("scan hands back", () => {
	test("turning 360 degrees on the spot hands the instruction back, and the count starts again", async () => {
		const wrapped = scanHandsBack(LIMIT)(scripted(Array.from({ length: 9 }, () => intentOf("look", 90))));
		expect(await answers(wrapped, Array(9).fill("find it"))).toEqual(["look", "look", "look", "hand-back", "look", "look", "look", "hand-back", "look"]);
	});

	test("one count serves instinct and movement, so a change of mode keeps it", async () => {
		const wrap = scanHandsBack(LIMIT);
		const instinct = wrap(scripted([intentOf("look", 90), intentOf("look", 90)]));
		const movement = wrap(scripted([intentOf("look", 90), intentOf("look", 90)]));
		expect(await answers(instinct, ["find it"])).toEqual(["look"]);
		expect(await answers(movement, ["find it", "find it"])).toEqual(["look", "look"]);
		expect(await answers(instinct, ["find it"])).toEqual(["hand-back"]);
	});

	test("a hand-back says how far it turned and keeps the answer's usage", async () => {
		const inner: ControlPolicy = {
			async propose() {
				return Result.ok<PolicyResult, DecisionError>({ kind: "act", proposal: { intent: intentOf("look", 90), stopWhen: [], reason: text("test", 60) }, confidence: null, usage: { inputTokens: 5, outputTokens: 2, costUsd: null } });
			},
		};

		const wrapped = scanHandsBack(90)(inner);
		const result = (await wrapped.propose(packet("find it"), new AbortController().signal)).unwrap("a result");

		expect(result).toMatchObject({ kind: "hand-back", reason: "unsure", usage: { inputTokens: 5, outputTokens: 2, costUsd: null } });
		expect(result.kind === "hand-back" ? result.why : "").toContain("90 degrees");
	});

	test("for any answers and instructions, it hands back exactly when the turning since the last step, drive or new instruction reaches the limit", async () => {
		await hegel.testAsync(async (tc) => {
			const steps = tc.draw(gs.arrays(gs.tuples(gs.sampledFrom(["look", "look", "look", "move", "drive", "stop"] as const), gs.integers({ minValue: -90, maxValue: 90 }), gs.sampledFrom(["a", "a", "b"])), { maxSize: 40 }));
			const wrapped = scanHandsBack(LIMIT)(scripted(steps.map(([kind, yaw]) => intentOf(kind, yaw))));
			const got = await answers(wrapped, steps.map(([, , instruction]) => instruction));
			let turned = 0;
			let instruction = "";

			const expected = steps.map(([kind, yaw, now]) => {
				if (now !== instruction) {
					instruction = now;
					turned = 0;
				}

				if (kind === "move" || kind === "drive") turned = 0;

				if (kind !== "look") return kind;
				turned += Math.abs(yaw);

				if (turned < LIMIT) return kind;
				turned = 0;

				return "hand-back";
			});

			expect(got).toEqual(expected);
		});
	});
});
