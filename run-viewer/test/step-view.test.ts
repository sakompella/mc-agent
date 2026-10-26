import { expect, test } from 'bun:test';
import * as hegel from '@hegeldev/hegel';
import * as gs from '@hegeldev/hegel/generators';
import { stepHTML } from '../src/step-view.ts';
import { steps } from '../src/steps.ts';
import type { Look, Run, Tool } from '../src/run.ts';

const START = 1_800_000_000_000;

const run = (moments: Run['moments']): Run => ({ id: 'r', startedAt: START, endedAt: START + 10_000, status: 'finished', objective: null, model: null, set: null, frameSize: null, evaluator: null, moments });

test('a call that showed images keeps its line, its folded result and a chip for each image', () => {
  hegel.test(tc => {
    const name = tc.draw(gs.sampledFrom(['read', 'bash', 'screenshot'])), count = tc.draw(gs.integers({ minValue: 1, maxValue: 3 }));
    const tool: Tool = { kind: 'tool', id: 'c1', at: START, end: START + 50, name, args: { path: '/work/frame.png' }, ok: true, result: 'shown 2 images' };
    const looks = Array.from({ length: count }, (_, i): Look => ({ kind: 'look', at: START + 50, image: `i${i}`, via: name, label: '/work/frame.png', call: 'c1' }));
    const r = run([tool, ...looks]), [step] = steps(r);

    expect(step).toBeDefined();
    const html = step ? stepHTML(r, step) : '';

    expect(html).toContain('data-call="c1"');
    expect(html).toContain(`<span class="name">${name}</span>`);
    expect(html).toContain('shown 2 images');

    for (const look of looks) expect(html).toContain(`data-image="${look.image}"`);
  });
});

test('a program a heredoc wrote shows its source once', () => {
  const source = 'import { mcsdk } from "mcsdk";\nawait mcsdk.core.observe({});';
  const command = `cat > obs.ts <<'E'\n${source}\nE\nbun run obs.ts`;

  const r = run([
    { kind: 'tool', id: 'b1', at: START, end: START + 100, name: 'bash', args: { command }, ok: true, result: 'exit code 0', bash: 1 },
    { kind: 'bash', at: START + 5, end: START + 90, id: 1, command, mode: 'waited', span: 's1', status: 'exit 0', tail: '', output: '' },
    { kind: 'execution', at: START + 10, end: START + 80, execution: 'x-1', program: '/work/obs.ts', source, claimedParent: 's1', bash: 1, spendUsd: 0 },
  ]);

  const [step] = steps(r), html = step ? stepHTML(r, step) : '';

  expect(html.split('observe').length - 1).toBe(1);
});
