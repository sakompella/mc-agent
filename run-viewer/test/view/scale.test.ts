import { expect, test } from 'bun:test';
import * as hegel from '@hegeldev/hegel';
import * as gs from '@hegeldev/hegel/generators';
import { centredOn, FOLD_MS, IDLE_MS, scale, windowOf, type Activity } from '../../src/view/scale.ts';

const START = 1_800_000_000_000;

const span = gs.integers({ minValue: 1, maxValue: 3_600_000 });

function activity(tc: hegel.TestCase, end: number): Activity[] {
  return tc.draw(gs.arrays(gs.tuples(gs.integers({ minValue: 0, maxValue: Math.floor((end - START) / 1000) }), gs.integers({ minValue: 0, maxValue: 400 })), { maxSize: 20 }))
    .map(([at, length]) => [START + at * 1000, START + (at + length) * 1000] as const);
}

test('the bar runs from the start to the end in order, and a place on it is the time it shows', () => {
  hegel.test(tc => {
    const end = START + tc.draw(span), bar = scale(START, end, activity(tc, end));
    const times = tc.draw(gs.arrays(gs.integers({ minValue: START, maxValue: end }), { minSize: 2, maxSize: 10 })).toSorted((a, b) => a - b);

    expect([bar.pos(START), bar.pos(end)]).toEqual([0, 1]);
    times.slice(1).forEach((at, i) => expect(bar.pos(at)).toBeGreaterThanOrEqual(bar.pos(times[i] ?? START)));

    for (const at of times) expect(Math.abs(bar.at(bar.pos(at)) - at)).toBeLessThan(1);
  });
});

test('a fold is a stretch longer than the idle limit in which nothing runs, and every such stretch is folded to the same width', () => {
  hegel.test(tc => {
    const end = START + tc.draw(span), busy = activity(tc, end), { folds, pos } = scale(START, end, busy);
    const free = (at: number): boolean => !busy.some(([from, to]) => from <= at && at < to) && !busy.some(([from]) => from === at);
    const shown = end - START - folds.reduce((sum, f) => sum + f.end - f.start - FOLD_MS, 0);

    for (const f of folds) {
      expect(f.end - f.start).toBeGreaterThan(IDLE_MS);
      expect(busy.some(([from, to]) => from < f.end && to > f.start)).toBe(false);
      expect(pos(f.end) - pos(f.start)).toBeCloseTo(FOLD_MS / shown);
    }

    const step = 30_000;

    for (let at = START; at + IDLE_MS + step < end; at += step) {
      const window = Array.from({ length: Math.ceil((IDLE_MS + step) / 1000) }, (_, i) => at + i * 1000);

      if (window.every(free)) expect(folds.some(f => f.start <= at && f.end >= at + IDLE_MS)).toBe(true);
    }
  });
});

test('a window is as long as it is asked to be, or the whole bar, stays inside the bar, and a place on it is the time it shows', () => {
  hegel.test(tc => {
    const end = START + tc.draw(span), bar = scale(START, end, activity(tc, end));
    const from = tc.draw(gs.integers({ minValue: START - 600_000, maxValue: end + 600_000 })), length = tc.draw(gs.integers({ minValue: 1_000, maxValue: 7_200_000 }));
    const shown = windowOf(bar, from, length);

    expect(shown.start).toBeGreaterThanOrEqual(START);
    expect(shown.end).toBeLessThanOrEqual(end);
    expect((bar.pos(shown.end) - bar.pos(shown.start)) * bar.length).toBeCloseTo(Math.min(length, bar.length), 0);

    const at = tc.draw(gs.integers({ minValue: Math.ceil(shown.start), maxValue: Math.floor(shown.end) }));

    expect(Math.abs(shown.at(shown.pos(at)) - at)).toBeLessThan(1);
    expect(shown.pos(at)).toBeGreaterThanOrEqual(-1e-9);
    expect(shown.pos(at)).toBeLessThanOrEqual(1 + 1e-9);
  });
});

test('a window centred on a time holds it', () => {
  hegel.test(tc => {
    const end = START + tc.draw(span), bar = scale(START, end, activity(tc, end));
    const at = tc.draw(gs.integers({ minValue: START, maxValue: end })), length = tc.draw(gs.integers({ minValue: 1_000, maxValue: 7_200_000 }));
    const shown = windowOf(bar, centredOn(bar, at, length), length);

    expect(at).toBeGreaterThanOrEqual(shown.start - 1);
    expect(at).toBeLessThanOrEqual(shown.end + 1);
  });
});
