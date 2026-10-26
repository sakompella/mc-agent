/** draw-random v1. The full language-independent contract is in ../DRAW_RANDOM.md. */
export type DrawRandom = {
  next: () => number;
  float: () => number;
  below: (n: number) => number;
  int: (lo: number, hi: number) => number;
  uniform: (lo: number, hi: number) => number;
  pick: <T>(items: readonly T[]) => T;
  sample: <T>(items: readonly T[], count: number) => T[];
  shuffle: <T>(items: readonly T[]) => T[];
};

export type DrawState = readonly [number, number, number, number];

const TWO_32 = 2 ** 32;

const rotl = (x: number, k: number): number => ((x << k) | (x >>> (32 - k))) >>> 0;

export const stateOf = (key: string): DrawState => {
  const digest = new Bun.CryptoHasher("sha256").update(key).digest();

  return [digest.readUInt32LE(0), digest.readUInt32LE(4), digest.readUInt32LE(8), digest.readUInt32LE(12)];
};

export const fromState = (initial: DrawState): DrawRandom => {
  if (initial.some(word => !Number.isInteger(word) || word < 0 || word >= TWO_32) || initial.every(word => word === 0)) {
    throw new RangeError("state must contain four unsigned 32-bit words, not all zero");
  }

  let [s0, s1, s2, s3] = initial;

  const next = (): number => {
    const result = Math.imul(rotl(Math.imul(s1, 5), 7), 9) >>> 0;
    const t = s1 << 9;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl(s3, 11);

    return result;
  };

  const float = (): number => ((next() >>> 5) * 2 ** 26 + (next() >>> 6)) / 2 ** 53;

  const below = (n: number): number => {
    if (!Number.isInteger(n) || n < 1 || n > TWO_32) {
      throw new RangeError("below requires an integer in [1, 2^32]");
    }

    const limit = TWO_32 - (TWO_32 % n);

    for (;;) {
      const x = next();

      if (x < limit) return x % n;
    }
  };

  const int = (lo: number, hi: number): number => {
    if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) {
      throw new RangeError("int requires safe integer endpoints");
    }

    return lo + below(hi - lo + 1);
  };

  const uniform = (lo: number, hi: number): number => {
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo || !Number.isFinite(hi - lo)) {
      throw new RangeError("uniform requires ordered finite endpoints and a finite span");
    }

    return lo + (hi - lo) * float();
  };

  const pick = <T>(items: readonly T[]): T => items[below(items.length)]!;

  const sample = <T>(items: readonly T[], count: number): T[] => {
    if (!Number.isInteger(count) || count < 0 || count > items.length) {
      throw new RangeError("sample requires an integer count in [0, length]");
    }

    const copy = [...items];

    for (let i = 0; i < count; i++) {
      const j = i + below(copy.length - i);
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
    }

    return copy.slice(0, count);
  };

  return { next, float, below, int, uniform, pick, sample, shuffle: items => sample(items, items.length) };
};

export const drawRandom = (name: string, seed: number): DrawRandom => {
  if (!Number.isSafeInteger(seed)) throw new RangeError("seed must be a safe integer");

  return fromState(stateOf(`${name}:${seed}`));
};
