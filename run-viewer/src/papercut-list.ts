import { esc } from './view/code-display.ts';
import type { Decision, Papercut, Verdict } from './run.ts';

export const VERDICTS: readonly Verdict[] = ['fixed', 'rejected', 'not-a-bug', 'waiting'];

export type DecisionFilter = Verdict | 'undecided' | 'all';

export const filterByDecision = (items: readonly Papercut[], filter: DecisionFilter): Papercut[] =>
  items.filter(item => filter === 'all' || (item.decision?.decision ?? 'undecided') === filter);

const section = (label: string, text: string | null): string => text ? `<div class="field"><span class="lbl">${label}</span>${esc(text)}</div>` : '';

function decisionHTML(decision: Decision | null): string {
  if (!decision) return '<div class="decision undecided">no decision yet</div>';
  const commit = decision.commit ? ` <span class="commit">${esc(decision.commit)}</span>` : '';

  return `<div class="decision ${decision.decision}"><b>${decision.decision}</b>${commit} ${esc(decision.reason)}<div class="evidence">${esc(decision.evidence)}</div></div>`;
}

/** One report with its decision. `when` is the time as markup: a link to the moment in its run, or a time that seeks there. */
export const papercutHTML = (item: Papercut, when: string, extra = ''): string =>
  `<article class="cut" data-id="${esc(item.id)}"><div class="head">${when}<span class="run">${esc(item.run)}</span></div><h3>${esc(item.summary)}</h3>`
  + `${section('expected', item.expected)}${section('happened', item.happened)}${section('reproduce', item.reproduce)}${decisionHTML(item.decision)}${extra}</article>`;

export interface DecisionForm {
  decision: string;
  reason: string;
  evidence: string;
  commit: string;
}

export interface DecisionBody {
  report: string;
  decision: string;
  reason: string;
  evidence: string;
  commit?: string;
}

/** The request body for a form: the commit goes only with a fix, whatever else was typed in its field. */
export function decisionBody(report: string, form: DecisionForm): DecisionBody {
  const body: DecisionBody = { report, decision: form.decision, reason: form.reason, evidence: form.evidence };

  if (form.decision === 'fixed') body.commit = form.commit;

  return body;
}
