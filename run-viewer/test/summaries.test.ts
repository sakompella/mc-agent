import { expect, test } from 'bun:test';
import * as hegel from '@hegeldev/hegel';
import * as gs from '@hegeldev/hegel/generators';
import { writtenCode } from '../src/summaries.ts';
import type { Run, Tool } from '../src/run.ts';

const START = 1_800_000_000_000;

const write = (end: number, path: string, content: string): Tool => ({ kind: 'tool', at: end - 5, end, name: 'write', args: { path, content }, ok: true, result: '' });

const run = (moments: Run['moments']): Run => ({ id: 'r', startedAt: START, endedAt: null, status: 'finished', objective: null, model: null, set: null, frameSize: null, evaluator: null, moments });

test("a file's code is its last write in the summary's window, marked against the write of it before", () => {
  hegel.test(tc => {
    const offsets = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 1_000 }), { minSize: 1, maxSize: 8, unique: true })).toSorted((a, b) => a - b);
    const paths = offsets.map(() => tc.draw(gs.sampledFrom(['/work/a.ts', '/work/b.ts'])));
    const writes = offsets.map((offset, i) => write(START + offset, paths[i] ?? '', `version ${i}`));
    const start = START + tc.draw(gs.integers({ minValue: 0, maxValue: 1_000 })), end = start + tc.draw(gs.integers({ minValue: 0, maxValue: 1_000 }));
    const ofA = offsets.flatMap((offset, i) => paths[i] === '/work/a.ts' ? [{ end: START + offset, content: `version ${i}` }] : []);
    const last = ofA.findLastIndex(w => w.end > start && w.end <= end), shown = ofA[last];

    expect(writtenCode(run(writes), '/work/a.ts', start, end)).toEqual(shown === undefined ? null : { text: shown.content, previous: ofA[last - 1]?.content });
  });
});

test('an edit shows what it replaced', () => {
  const edit: Tool = { kind: 'tool', at: START, end: START + 1, name: 'edit', args: { path: '/work/a.ts', edits: [{ oldText: 'one', newText: 'two' }] }, ok: true, result: '' };

  expect(writtenCode(run([edit]), '/work/a.ts', START, START + 1)).toEqual({ text: '- one\n+ two', previous: undefined });
});
