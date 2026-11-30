import type { HelperRead, PlumbingError } from "./public.ts";
import type { AiError } from "./public-ai.ts";
import type { ErrorCode, Refusal } from "./public-broker.ts";

export type { ErrorCode, Refusal } from "./public-broker.ts";

type LogError = PlumbingError | { kind: "Quota" | "TraceFailed"; message: string };

type Context = "plumbing" | "ai" | "log";

/** The SDK error kind of each broker refusal code, null where the code has none of its own. */
export const REFUSAL_KINDS = {
	"bad-json": null,
	"bad-request": "BadArgument",
	"unknown-kind": null,
	"too-large": null,
	"not-bound": null,
	"execution-ended": "Cancelled",
	"no-control": "NoControl",
	preempted: "Preempted",
	"read-off": "ReadOff",
	"client-gone": "ClientGone",
	"trace-failed": "TraceFailed",
	"unknown-alias": "UnknownAlias",
	"unknown-frame": "UnknownFrame",
	"spend-cap": "SpendCap",
	busy: "Busy",
	quota: "Quota",
	"model-error": "ModelError",
	"bad-image": "BadImage",
	"frames-off": "BadArgument",
} as const satisfies Record<ErrorCode, PlumbingError["kind"] | AiError["kind"] | LogError["kind"] | null>;

const isErrorCode = (code: string): code is ErrorCode => Object.hasOwn(REFUSAL_KINDS, code);

/** The SDK's error kind for a broker refusal code, the code itself where the SDK has no kind of its own for it. */
export const refusalKind = (code: string): string => (isErrorCode(code) ? (REFUSAL_KINDS[code] ?? code) : code);

/** The `AiError` of a refusal of an AI request: `ModelError` for a code the AI calls have no kind of their own for. */
const aiRefusalError = (refusal: Refusal): AiError => {
	const kind = REFUSAL_KINDS[refusal.code];

	switch (kind) {
		case "BadImage":
			if (refusal.reason !== undefined) return { kind, reason: refusal.reason, message: refusal.message };
			break;
		case "BadArgument":
		case "UnknownAlias":
		case "UnknownFrame":
		case "SpendCap":
		case "Busy":
		case "ModelError":
		case "ClientGone":
		case "Cancelled":
			return { kind, message: refusal.message };
	}

	return { kind: "ModelError", message: refusal.message };
};

/** The error of a refusal of a plumbing or log request, `reads` being those the request asked for; it throws on a refusal the SDK should never get. */
const plumbingRefusalError = (refusal: Refusal, context: "plumbing" | "log", reads: readonly HelperRead[]): PlumbingError | LogError => {
	const kind = REFUSAL_KINDS[refusal.code];
	const field = (refusal.field ?? "").replace(/^\//, "");

	switch (kind) {
		case "BadArgument":
			return { kind, phase: "validation", field, message: refusal.message };
		case "ReadOff": {
			const read = reads[Number(field.split("/")[1])];

			if (read !== undefined) return { kind, phase: "validation", read, message: refusal.message };
			break;
		}

		case "NoControl":
			return { kind, phase: "ownership", message: refusal.message };
		case "Preempted":
			if (refusal.by !== undefined && refusal.at !== undefined) return { kind, phase: "ownership", by: refusal.by, at: refusal.at, message: refusal.message };
			break;
		case "Busy":
		case "ClientGone":
			return { kind, phase: "dispatch" };
		case "Cancelled":
			return { kind, phase: "ownership", reason: "control-lost" };
		case "Quota":
		case "TraceFailed":
			if (context === "log") return { kind, message: refusal.message };
	}

	throw new Error(`mcsdk: the broker refused a request: ${refusal.code}: ${refusal.message}`);
};

export function refusalError(refusal: Refusal, context: "ai"): AiError;
export function refusalError(refusal: Refusal, context: "log"): LogError;
export function refusalError(refusal: Refusal, context: "plumbing", reads?: readonly HelperRead[]): PlumbingError;
export function refusalError(refusal: Refusal, context: Context, reads: readonly HelperRead[] = []): PlumbingError | AiError | LogError {
	return context === "ai" ? aiRefusalError(refusal) : plumbingRefusalError(refusal, context, reads);
}
