const two = (value: number): string => String(value).padStart(2, "0");

const date = (when: Date): string => `${when.getFullYear()}${two(when.getMonth() + 1)}${two(when.getDate())}`;

const clock = (when: Date): string => `${two(when.getHours())}${two(when.getMinutes())}${two(when.getSeconds())}`;

/** `20261026-142501`, local time: the stamp in log file names. */
export const stamp = (when: Date): string => `${date(when)}-${clock(when)}`;

/** `2026-10-26T14:25:01`, local time. */
export const isoLocal = (when: Date): string => `${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())}T${two(when.getHours())}:${two(when.getMinutes())}:${two(when.getSeconds())}`;

/** `2026-10-26T14:25:01+0000`, local time with its offset from UTC. */
export const isoLocalOffset = (when: Date): string => {
	const minutes = -when.getTimezoneOffset();

	return `${isoLocal(when)}${minutes < 0 ? "-" : "+"}${two(Math.floor(Math.abs(minutes) / 60))}${two(Math.abs(minutes) % 60)}`;
};
