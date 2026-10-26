import type { ImageProblem, HelperRead, AiError, PlumbingError } from "./public.ts";

export type ErrorCode = "bad-json" | "bad-request" | "unknown-kind" | "too-large" | "not-bound" | "execution-ended" | "no-control" | "read-off" | "client-gone" | "trace-failed" | "unknown-alias" | "unknown-frame" | "spend-cap" | "busy" | "quota" | "model-error" | "bad-image";

/** A refused request. `field` is a JSON pointer into the request at what was refused, for `bad-request` and `read-off`; `reason` says what is wrong with the image of a `bad-image`. */
export type Refusal = { code: ErrorCode; message: string; field?: string; reason?: ImageProblem };

type LogError = PlumbingError | { kind: "Quota" | "TraceFailed"; message: string };

type Context = "plumbing" | "ai" | "log";

const kinds = {
	"bad-json": null, "bad-request": "BadArgument", "unknown-kind": null, "too-large": null, "not-bound": null,
	"execution-ended": "Cancelled", "no-control": "NoControl", "read-off": "ReadOff", "client-gone": "ClientGone",
	"trace-failed": "TraceFailed", "unknown-alias": "UnknownAlias", "unknown-frame": "UnknownFrame", "spend-cap": "SpendCap",
	busy: "Busy", quota: "Quota", "model-error": "ModelError", "bad-image": "BadImage",
} as const satisfies Record<ErrorCode, PlumbingError["kind"] | AiError["kind"] | LogError["kind"] | null>;

export function refusalError(refusal: Refusal, context: "ai"): AiError;
export function refusalError(refusal: Refusal, context: "log"): LogError;
export function refusalError(refusal: Refusal, context: "plumbing", reads?: readonly HelperRead[]): PlumbingError;
export function refusalError(refusal: Refusal, context: Context, reads: readonly HelperRead[] = []): PlumbingError | AiError | LogError {
	const kind = kinds[refusal.code];

	if (context === "ai") {
		switch (kind) {
			case "BadImage":
				if (refusal.reason !== undefined) return { kind, reason: refusal.reason, message: refusal.message };
				break;
			case "BadArgument": case "UnknownAlias": case "UnknownFrame": case "SpendCap": case "Busy": case "ModelError": case "ClientGone": case "Cancelled":
				return { kind, message: refusal.message };
		}

		return { kind: "ModelError", message: refusal.message };
	}

	const field = (refusal.field ?? "").replace(/^\//, "");

	switch (kind) {
		case "BadArgument": return { kind, phase: "validation", field, message: refusal.message };
		case "ReadOff": {
			const read = reads[Number(field.split("/")[1])];

			if (read !== undefined) return { kind, phase: "validation", read };
			break;
		}

		case "NoControl": return { kind, phase: "ownership" };
		case "Busy": case "ClientGone": return { kind, phase: "dispatch" };
		case "Cancelled": return { kind, phase: "ownership", reason: "control-lost" };
		case "Quota": case "TraceFailed":
			if (context === "log") return { kind, message: refusal.message };
	}

	throw new Error(`mcsdk: the broker refused a request: ${refusal.code}: ${refusal.message}`);
}
