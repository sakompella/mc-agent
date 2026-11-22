/** A heartbeat waits from `minMs` to `maxMs` of play, and a run has at most `pending` heartbeats waiting at once. */
export const HEARTBEAT_LIMITS = { minMs: 5_000, maxMs: 86_400_000, pending: 8 } as const;

const UNITS = new Map([
	["h", 3_600_000],
	["m", 60_000],
	["s", 1_000],
]);

/** A delay written as a whole number and one unit, `30s`, `3m` or `1h`, in milliseconds; null for any other text. */
export const parseDelay = (text: string): number | null => {
	const match = /^(\d+)([hms])$/.exec(text);
	const unit = UNITS.get(match?.[2] ?? "");

	return match === null || unit === undefined ? null : Number(match[1]) * unit;
};

/** `ms` rounded to the second and written in hours, minutes and seconds: `5m`, `1h30m`, `2m5s`. */
export const delayText = (ms: number): string => {
	const seconds = Math.round(ms / 1_000);

	const parts = [
		[Math.floor(seconds / 3_600), "h"],
		[Math.floor((seconds % 3_600) / 60), "m"],
		[seconds % 60, "s"],
	] as const;

	const text = parts.flatMap(([count, unit]) => (count === 0 ? [] : [`${count}${unit}`])).join("");

	return text === "" ? "0s" : text;
};
