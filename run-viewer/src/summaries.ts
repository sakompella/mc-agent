import { esc } from './code-display.ts';
import { clockText } from './step-view.ts';
import type { Run, Story, Summaries } from './run.ts';

/** The raw evidence a story paragraph links to, as chips that jump to each moment. */
function evidenceHTML(r: Run, s: Story): string {
  const at = (pick: (m: Run['moments'][number]) => boolean): number | undefined => r.moments.find(pick)?.at;
  const chip = (when: number | undefined, text: string): string => when === undefined ? '' : `<span class="chip" data-at="${when}">${esc(text)}</span>`;
  const looks = r.moments.filter(m => m.kind === 'look' && m.at > s.start && m.at <= s.end && s.links.frames.includes(m.image));

  return [
    ...s.links.bash.map(id => chip(at(m => m.kind === 'bash' && m.id === id), `bash ${id}`)),
    ...s.links.executions.map(x => chip(at(m => m.kind === 'execution' && m.execution === x), `program ${x}`)),
    ...looks.map((look, i) => chip(look.at, `look ${i + 1}`)),
  ].join('');
}

/** One story paragraph: its time span, which jumps to its start, its text and its evidence. */
export function storyHTML(r: Run, s: Story): string {
  const span = `<span class="tm" data-at="${s.start}">${clockText(s.start - r.startedAt)}–${clockText(s.end - r.startedAt)}</span>`;

  return `<div class="sum" data-start="${s.start}" data-end="${s.end}">${span}<div class="text">${esc(s.text)}</div><div class="ev">${evidenceHTML(r, s)}</div></div>`;
}

/** The line that says the text is a model's summary, with the run's summary spend and what is still to come. */
export function statusText(s: Summaries): string {
  const tokens = `${((s.spend.inputTokens + s.spend.outputTokens) / 1000).toFixed(1)}k of ${(s.capTokens / 1000).toFixed(0)}k tokens`;
  const state = s.state === 'off' ? 'summaries off: no openai endpoint' : s.state === 'capped' ? `token cap reached, ${s.pending} not summarized` : s.pending ? `${s.pending} to come` : '';
  const error = s.error ? `last call failed: ${s.error}` : '';

  return [`summaries by ${s.model}, not the agent`, `${s.spend.calls} calls`, tokens, state, error].filter(Boolean).join(' · ');
}
