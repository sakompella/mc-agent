import { expect, test } from 'bun:test';
import * as hegel from '@hegeldev/hegel';
import * as gs from '@hegeldev/hegel/generators';
import { esc } from '../../src/view/code-display.ts';
import { jsonHTML } from '../../src/view/json-view.ts';
import type { Schema } from 'effect';

type Json = Schema.Json;


const value = (tc: hegel.TestCase, depth: number): Json => {
  const branch = depth > 2 ? 0 : tc.draw(gs.integers({ minValue: 0, maxValue: 2 }));

  if (branch === 0) return [tc.draw(gs.text({ maxSize: 8 })), tc.draw(gs.integers({ minValue: -99, maxValue: 99 })), tc.draw(gs.booleans()), null][tc.draw(gs.integers({ minValue: 0, maxValue: 3 }))] ?? null;
  const items = Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 3 })) }, () => value(tc, depth + 1));

  return branch === 1 ? items : Object.fromEntries(items.map((item, i) => [`k${i}`, item]));
};

const containers = (v: Json): number => v instanceof Object ? (Object.keys(v).length ? 1 : 0) + Object.values(v).reduce((n: number, item: Json) => n + containers(item), 0) : 0;

const leaves = (v: Json): Json[] => v instanceof Object ? Object.values(v).flatMap(leaves) : [v];

test('a JSON tree folds each non-empty object and array and shows every value in it as JSON', () => {
  hegel.test(tc => {
    const v = value(tc, 0), html = jsonHTML(v);

    expect(html.split('<details').length - 1).toBe(containers(v));

    for (const leaf of leaves(v)) expect(html).toContain(esc(JSON.stringify(leaf)));
  });
});
