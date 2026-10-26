import { expect, test } from 'bun:test';
import * as hegel from '@hegeldev/hegel';
import * as gs from '@hegeldev/hegel/generators';
import { only, sum, tally } from '../../src/view/heat.ts';
import type { Cell, HeatRun } from '../../src/wire.ts';

const cell = gs.tuples(gs.integers({ minValue: -3, maxValue: 3 }), gs.integers({ minValue: -3, maxValue: 3 }), gs.integers({ minValue: 1, maxValue: 400 }), gs.integers({ minValue: 1, maxValue: 9 }));

const run = (id: string, cells: Cell[]): HeatRun => ({
  id, world: { kind: 'arena' }, task: null, scene: 's', agent: 'a', label: null, set: 'lamo', frame: null, date: '2026-10-26', region: null, end: 'time', done: false,
  timeToDoneS: null, runS: 1, replay: false, sampleS: 0.05, cells, path: [],
});

test('the heat of some runs is each column added up over them', () => {
  hegel.test(tc => {
    const runs = tc.draw(gs.arrays(gs.arrays(cell, { maxSize: 12 }), { maxSize: 5 })).map((cells, i) => {
      const unique = new Map(cells.map(([x, z, dwell, visits]) => [`${x},${z}`, { x, z, dwellS: dwell / 20, visits }]));

      return run(String(i), [...unique.values()]);
    });

    const columns = [...sum(runs).values()];

    expect(new Set(columns.map(c => `${c.x},${c.z}`)).size).toBe(columns.length);

    for (const c of columns) {
      const mine = runs.flatMap(r => r.cells.filter(o => o.x === c.x && o.z === c.z));
      expect(c.visits).toBe(mine.reduce((total, o) => total + o.visits, 0));
      expect(c.dwellS).toBeCloseTo(mine.reduce((total, o) => total + o.dwellS, 0));
    }

    expect(columns.length).toBe(new Set(runs.flatMap(r => r.cells.map(c => `${c.x},${c.z}`))).size);
  });
});

test('showing only a run hides the others, and asking again shows them all', () => {
  hegel.test(tc => {
    const ids = [...new Set(tc.draw(gs.arrays(gs.text({ maxSize: 3 }), { minSize: 1, maxSize: 6 })))];
    const id = ids[tc.draw(gs.integers({ minValue: 0, maxValue: ids.length - 1 }))] ?? '';
    const hidden = new Set(tc.draw(gs.arrays(gs.sampledFrom(ids), { maxSize: 6 })));
    const solo = only(ids, hidden, id), soloAlready = ids.every(other => (other === id) !== hidden.has(other));

    expect(ids.filter(other => !solo.has(other))).toEqual(soloAlready ? ids : [id]);
    expect(only(ids, only(ids, new Set(), id), id).size).toBe(0);
  });
});

test('ten thousand runs on the same hundred columns tally to those columns and a box around them', () => {
  const cells = Array.from({ length: 100 }, (_, i) => ({ x: 900 + (i % 10), z: 100 + Math.floor(i / 10), dwellS: 0.05, visits: 1 }));
  const runs = Array.from({ length: 10_000 }, (_, i) => run(String(i), cells));
  const counted = tally(runs, new Set(['0']));

  expect(counted.cells.size).toBe(100);
  expect(counted.cells.get('905,103')?.visits).toBe(9_999);
  expect(counted.max.visits).toBe(9_999);
  expect(counted.box).toEqual({ x0: 897, z0: 97, x1: 913, z1: 113 });
});
