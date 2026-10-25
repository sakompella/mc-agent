import { expect, test } from 'bun:test';
import * as hegel from '@hegeldev/hegel';
import * as gs from '@hegeldev/hegel/generators';
import { codePane } from '../src/code-pane.ts';
import type { Bash, Execution, Run } from '../src/run.ts';

const START = 1_800_000_000_000;

const bash = (at: number, end: number | null, status: string | null): Bash => ({ kind: 'bash', at, end, id: at, command: `sleep ${at}`, mode: 'async', span: `s${at}`, status, tail: null, output: null });

const execution = (at: number, end: number | null, source: string | null): Execution => ({ kind: 'execution', at, end, execution: `x-${at}`, program: '/work/walk.ts', source, claimedParent: null, bash: null, spendUsd: null });

const run = (status: string, moments: Run['moments']): Run => ({ id: 'r', startedAt: START, endedAt: null, status, objective: null, model: null, set: null, frameSize: null, evaluator: null, moments });

test('in a stopped run, a command or execution that never ended is interrupted at every later time, and running while the run is live', () => {
  hegel.test(tc => {
    const at = START + tc.draw(gs.integers({ minValue: 0, maxValue: 10_000 }));
    const later = at + tc.draw(gs.integers({ minValue: 0, maxValue: 100_000 }));
    const unended = tc.draw(gs.sampledFrom(['bash', 'execution'] as const)) === 'bash' ? bash(at, null, null) : execution(at, null, null);

    expect(codePane(run('finished', [unended]), later)).toMatchObject({ running: false, status: 'interrupted' });
    expect(codePane(run('running', [unended]), later)).toMatchObject({ running: true, status: 'running' });
  });
});

test("an interrupted bash command keeps the status its reader gave it", () => {
  expect(codePane(run('finished', [bash(START, null, 'interrupted')]), START + 5)).toMatchObject({ running: false, status: 'interrupted' });
});

test("an execution's code is its source once its end arrives, and says why it is missing before", () => {
  const open = execution(START, null, null);

  expect(codePane(run('running', [open]), START + 10)?.text).toBe('(the source is recorded when the execution ends)');
  expect(codePane(run('finished', [open]), START + 10)?.text).toBe('(the run stopped before the execution ended, so its source was not recorded)');
  expect(codePane(run('running', [execution(START, START + 5, 'console.log(1);')]), START + 10)).toMatchObject({ text: 'console.log(1);', running: false, status: 'ended' });
});
