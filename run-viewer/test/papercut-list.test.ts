import { expect, test } from 'bun:test';
import * as hegel from '@hegeldev/hegel';
import * as gs from '@hegeldev/hegel/generators';
import { decisionBody, filterByDecision, papercutHTML, VERDICTS } from '../src/papercut-list.ts';
import type { Papercut, Verdict } from '../src/run.ts';

const papercut = (id: string, decision: Verdict | null): Papercut => ({
  id, run: 'r', at: 0, offsetS: 0, summary: `summary ${id}`, expected: 'e', happened: 'h', reproduce: null,
  decision: decision && { report: id, decision, reason: 'why', evidence: 'what', commit: decision === 'fixed' ? 'abc1234' : null, at: '2026-10-26T00:00:00.000Z' },
});

test('each filter keeps the reports with that decision, and together they keep every report once', () => {
  hegel.test(tc => {
    const decisions = tc.draw(gs.arrays(gs.sampledFrom<Verdict | null>([null, ...VERDICTS]), { maxSize: 12 }));
    const items = decisions.map((decision, i) => papercut(`id${i}`, decision));
    const parts = [...VERDICTS, 'undecided' as const].map(filter => filterByDecision(items, filter));

    expect(filterByDecision(items, 'all')).toEqual(items);
    expect(parts.flat().toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(items.toSorted((a, b) => a.id.localeCompare(b.id)));

    for (const [i, filter] of VERDICTS.entries()) expect(parts[i]?.map(item => item.decision?.decision)).toEqual((parts[i] ?? []).map(() => filter));
  });
});

test('a report shows its decision, its commit and the evidence, and its text is escaped', () => {
  const html = papercutHTML({ ...papercut('a', 'fixed'), summary: '<b>bold</b>' }, '<span class="tm">0:05</span>');

  expect(html).toContain('&lt;b&gt;bold&lt;/b&gt;');
  expect(html).toContain('<b>fixed</b> <span class="commit">abc1234</span> why');
  expect(html).toContain('what');
});

test('a commit typed under fixed is sent only while the decision is fixed', () => {
  hegel.test(tc => {
    const decision = tc.draw(gs.sampledFrom<Verdict>(VERDICTS)), commit = tc.draw(gs.text({ maxSize: 12 }));
    const body = decisionBody('id', { decision, reason: 'why', evidence: 'what', commit });

    expect('commit' in body).toBe(decision === 'fixed');
    expect(body.decision).toBe(decision);
  });
});
