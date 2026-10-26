import { expect, test } from 'bun:test';
import * as hegel from '@hegeldev/hegel';
import * as gs from '@hegeldev/hegel/generators';
import { bounds, stillAt } from '../../src/view/arena-map.ts';
import type { Region } from '../../src/run.ts';

const coordinate = gs.integers({ minValue: -30_000_000, maxValue: 30_000_000 });

test('the map holds every region and point with room around them, and at least 16 blocks a side', () => {
  hegel.test(tc => {
    const regions: Region[] = tc.draw(gs.arrays(gs.tuples(coordinate, coordinate, coordinate, gs.integers({ minValue: 0, maxValue: 200 }), gs.integers({ minValue: 0, maxValue: 200 })), { maxSize: 3 }))
      .map(([x, y, z, dx, dz]) => [x, y, z, x + dx, y, z + dz]);

    const points = tc.draw(gs.arrays(gs.tuples(coordinate, coordinate), { maxSize: 20 })).map(([x, z]) => ({ x: x + 0.5, z: z - 0.25 }));
    const box = bounds(regions, points);

    expect(box.x1 - box.x0).toBeGreaterThanOrEqual(16);
    expect(box.z1 - box.z0).toBeGreaterThanOrEqual(16);

    for (const r of regions) {
      expect(r[0] - box.x0).toBeGreaterThanOrEqual(2); expect(box.x1 - (r[3] + 1)).toBeGreaterThanOrEqual(2);
      expect(r[2] - box.z0).toBeGreaterThanOrEqual(2); expect(box.z1 - (r[5] + 1)).toBeGreaterThanOrEqual(2);
    }

    for (const p of points) {
      expect(Math.floor(p.x) - box.x0).toBeGreaterThanOrEqual(2); expect(box.x1 - Math.floor(p.x) - 1).toBeGreaterThanOrEqual(2);
      expect(Math.floor(p.z) - box.z0).toBeGreaterThanOrEqual(2); expect(box.z1 - Math.floor(p.z) - 1).toBeGreaterThanOrEqual(2);
    }
  });
});

test('a box holds a million points', () => {
  const points = Array.from({ length: 1_000_000 }, (_, i) => ({ x: i % 1000, z: -(i % 777) }));

  expect(bounds([], points)).toEqual({ x0: -2, z0: -778, x1: 1002, z1: 3 });
});

test('the feet stayed put when every sample is within a block of the first', () => {
  hegel.test(tc => {
    const steps = tc.draw(gs.arrays(gs.tuples(gs.floats({ minValue: -3, maxValue: 3 }), gs.floats({ minValue: -3, maxValue: 3 })), { maxSize: 20 }));
    const points = steps.map(([dx, dz]) => ({ x: 900.5 + dx, z: 110.5 + dz }));
    const still = points.every(p => Math.abs(p.x - 900.5 - (steps[0]?.[0] ?? 0)) < 1 && Math.abs(p.z - 110.5 - (steps[0]?.[1] ?? 0)) < 1);

    expect(stillAt(points)).toEqual(points.length && still ? points[0] ?? null : null);
  });
});
