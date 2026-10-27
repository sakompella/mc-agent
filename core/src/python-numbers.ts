/**
 * Python's float arithmetic and formatting where the readers' output depends on it: `round`, `repr`, `f"{x:.nf}"`, `f"{x:g}"`, `sum`, `math.fsum`,
 * `statistics.fmean` and `statistics.median`. Rounding works on a float's exact value and breaks ties to even, as Python does.
 */

/** `x` exactly, as `units / 10^scale`, with its sign apart. */
const exact = (x: number): { readonly negative: boolean; readonly units: bigint; readonly scale: number } => {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, x);
	const bits = view.getBigUint64(0);
	const field = Number((bits >> 52n) & 0x7ffn);
	const fraction = bits & 0xfffffffffffffn;
	const mantissa = field === 0 ? fraction : fraction | (1n << 52n);
	const power = (field === 0 ? 1 : field) - 1075;
	const negative = bits >> 63n === 1n;

	return power >= 0 ? { negative, units: mantissa << BigInt(power), scale: 0 } : { negative, units: mantissa * 5n ** BigInt(-power), scale: -power };
};

/** `units / 10^scale` rounded to a multiple of `10^-decimals`, ties to even, as `rounded / 10^decimals`. */
const roundTo = (units: bigint, scale: number, decimals: number): bigint => {
	if (scale <= decimals) return units * 10n ** BigInt(decimals - scale);
	const step = 10n ** BigInt(scale - decimals);
	const quotient = units / step;
	const twice = (units % step) * 2n;

	return twice > step || (twice === step && quotient % 2n === 1n) ? quotient + 1n : quotient;
};

const placed = (rounded: bigint, decimals: number): string => {
	if (decimals <= 0) return (rounded * 10n ** BigInt(-decimals)).toString();
	const digits = rounded.toString().padStart(decimals + 1, "0");

	return `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
};

/** `f"{x:.{decimals}f}"`. */
export const fixed = (x: number, decimals: number): string => {
	const { negative, units, scale } = exact(x);

	return `${negative ? "-" : ""}${placed(roundTo(units, scale, decimals), decimals)}`;
};

/** `round(x, decimals)` of a float. */
export const round = (x: number, decimals: number): number => (Number.isFinite(x) ? Number(fixed(x, decimals)) : x);

/** `repr(x)` of a float, as `json.dumps` writes it too. */
export const pythonFloat = (number: number): string => {
	if (Number.isNaN(number)) return "NaN";

	if (!Number.isFinite(number)) return number > 0 ? "Infinity" : "-Infinity";
	const sign = number < 0 || Object.is(number, -0) ? "-" : "";
	const [mantissa = "0", exponentText = "0"] = Math.abs(number).toExponential().split("e");
	const digits = mantissa.replace(".", "");
	const exponent = Number(exponentText);

	if (exponent < -4 || exponent >= 16) {
		const significand = digits.length === 1 ? digits : `${digits.slice(0, 1)}.${digits.slice(1)}`;

		return `${sign}${significand}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
	}

	if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;

	return `${sign}${digits.slice(0, exponent + 1).padEnd(exponent + 1, "0")}.${digits.slice(exponent + 1) || "0"}`;
};

/** A number `JSON.parse` read from Python's text, as Python wrote it: a safe integer as an int, any other number as a float. */
export const pythonNumber = (x: number): string => (Number.isSafeInteger(x) && !Object.is(x, -0) ? String(x) : pythonFloat(x));

const SIGNIFICANT = 6;

const trimmed = (text: string): string => (text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text);

/** `f"{x:g}"`. */
export const general = (x: number): string => {
	if (x === 0) return Object.is(x, -0) ? "-0" : "0";
	const { negative, units, scale } = exact(x);
	const magnitude = units.toString().length - 1 - scale;
	const first = roundTo(units, scale, SIGNIFICANT - 1 - magnitude);
	const exponent = first.toString().length > SIGNIFICANT ? magnitude + 1 : magnitude;
	const decimals = SIGNIFICANT - 1 - exponent;
	const rounded = roundTo(units, scale, decimals);
	const sign = negative ? "-" : "";

	if (exponent >= -4 && exponent < SIGNIFICANT) return `${sign}${trimmed(placed(rounded, decimals))}`;
	const digits = rounded.toString();
	const mantissa = trimmed(`${digits.slice(0, 1)}.${digits.slice(1)}`);

	return `${sign}${mantissa}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
};

/** The builtin `sum` of floats, which compensates its rounding (Neumaier) since Python 3.12. */
export const sum = (values: Iterable<number>): number => {
	let total = 0;
	let compensation = 0;

	for (const value of values) {
		const next = total + value;
		compensation += Math.abs(total) >= Math.abs(value) ? total - next + value : value - next + total;
		total = next;
	}

	return compensation !== 0 && Number.isFinite(compensation) ? total + compensation : total;
};

/** `math.fsum`: the correctly rounded sum (Shewchuk's partials, as CPython keeps them). */
export const fsum = (values: Iterable<number>): number => {
	const partials: number[] = [];

	for (const value of values) {
		let x = value;
		let kept = 0;

		for (const partial of partials) {
			const [big, small] = Math.abs(x) < Math.abs(partial) ? [partial, x] : [x, partial];
			const high = big + small;
			const low = small - (high - big);

			if (low !== 0) partials[kept++] = low;

			x = high;
		}

		partials.length = kept;
		partials.push(x);
	}

	let at = partials.length;

	if (at === 0) return 0;
	let high = partials[--at] ?? 0;
	let low = 0;

	while (at > 0) {
		const x = high;
		const y = partials[--at] ?? 0;
		high = x + y;
		low = y - (high - x);

		if (low !== 0) break;
	}

	const below = partials[at - 1] ?? 0;

	if (at > 0 && ((low < 0 && below < 0) || (low > 0 && below > 0))) {
		const doubled = low * 2;
		const candidate = high + doubled;

		if (doubled === candidate - high) high = candidate;
	}

	return high;
};

/** `statistics.fmean` of a non-empty list. */
export const fmean = (values: ReadonlyArray<number>): number => fsum(values) / values.length;

/** `statistics.median` of a non-empty list. */
export const median = (values: ReadonlyArray<number>): number => {
	const sorted = values.toSorted((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);

	return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};
