import { expect, test } from 'bun:test';
import * as hegel from '@hegeldev/hegel';
import * as gs from '@hegeldev/hegel/generators';
import { FOLD_MS, IDLE_MS, scale } from '../src/scale.ts';

const START = 1_800_000_000_000;

const span = gs.integers({ minValue: 1, maxValue: 3_600_000 });

test('the bar runs from the start to the end in order, and a place on it is the time it shows', () => {
  hegel.test(tc => {
    const end = START + tc.draw(span), activity = tc.draw(gs.arrays(gs.integers({ minValue: START, maxValue: end }), { maxSize: 30 }));
    const bar = scale(START, end, activity), times = tc.draw(gs.arrays(gs.integers({ minValue: START, maxValue: end }), { minSize: 2, maxSize: 10 })).toSorted((a, b) => a - b);

    expect([bar.pos(START), bar.pos(end)]).toEqual([0, 1]);
    times.slice(1).forEach((at, i) => expect(bar.pos(at)).toBeGreaterThanOrEqual(bar.pos(times[i] ?? START)));

    for (const at of times) expect(Math.abs(bar.at(bar.pos(at)) - at)).toBeLessThan(1);
  });
});

test('each stretch with no activity longer than the idle limit is folded, and no activity falls inside a fold', () => {
  hegel.test(tc => {
    const end = START + tc.draw(span), activity = tc.draw(gs.arrays(gs.integers({ minValue: START, maxValue: end }), { maxSize: 30 }));
    const points = [START, ...activity, end].toSorted((a, b) => a - b);
    const gaps = points.slice(1).flatMap((at, i) => at - (points[i] ?? START) > IDLE_MS ? [[points[i] ?? START, at]] : []);
    const { folds, pos } = scale(START, end, activity);

    const shown = end - START - folds.reduce((sum, f) => sum + f.end - f.start - FOLD_MS, 0);

    expect(folds.map(f => [f.start, f.end])).toEqual(gaps);

    for (const f of folds) {
      expect(activity.some(at => at > f.start && at < f.end)).toBe(false);
      expect(pos(f.end) - pos(f.start)).toBeCloseTo(FOLD_MS / shown);
    }
  });
});
