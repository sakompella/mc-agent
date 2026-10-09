import type { JsonObject } from "@earendil-works/pi-durable";
import type { LogLine } from "./episode.ts";

/** Local time without a zone, as Python's `datetime.now().isoformat(timespec="milliseconds")`. */
export const localIso = (ms: number): string => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, -1);

export const thinkingTokens = (usage: JsonObject | null): number | null => {
	const details = usage?.output_tokens_details as { thinking_tokens?: unknown } | undefined;
	return typeof details?.thinking_tokens === "number" ? details.thinking_tokens : null;
};

/** The log file: one JSON line per decision, ready for `agent/live_eval.py`. */
export const toJsonl = (lines: readonly LogLine[]): string => lines.map((line) => `${JSON.stringify(line)}\n`).join("");
