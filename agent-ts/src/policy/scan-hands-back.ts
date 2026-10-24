import { Result } from "better-result";
import { type Revision, text } from "../../../sandbox/src/bridge/ids.ts";
import type { ControlPolicy, PolicyResult } from "./policy.ts";

type HandBack = Extract<PolicyResult, { kind: "hand-back" }>;

/**
 * A test switch (`--scan-hands-back DEGREES`): once the controllers together have asked to turn the camera this many degrees under one
 * instruction without a step or a drive, the answer that would turn further hands the instruction back to the mind instead. The mind then
 * sees the picture and is told the views from here repeat. The count is shared by instinct and movement, so a switch of mode keeps it, and
 * starts again with each new instruction, even one with the same words. It adds no input and names no scene. Off by default.
 */
export function scanHandsBack(limitDegrees: number) {
	let instruction: Revision | null = null;
	let turned = 0;

	return function wrap<R extends PolicyResult>(inner: ControlPolicy<R>): ControlPolicy<R | HandBack> {
		return {
			async propose(packet, signal) {
				if (packet.instructionRevision !== instruction) {
					instruction = packet.instructionRevision;
					turned = 0;
				}

				const result = await inner.propose(packet, signal);

				if (result.isErr() || result.value.kind !== "act") return result;
				const { intent } = result.value.proposal;

				if (intent.kind === "move" || intent.kind === "drive") turned = 0;

				if (intent.kind !== "look") return result;
				turned += Math.abs(intent.yaw);

				if (turned < limitDegrees) return result;
				const why = `it was asked to turn ${Math.round(turned)} degrees on the spot without walking; the views from here repeat, so choose where to stand`;
				turned = 0;

				return Result.ok({ kind: "hand-back", reason: "unsure", why: text(why, 120), usage: result.value.usage, answer: result.value.answer });
			},
		};
	};
}
