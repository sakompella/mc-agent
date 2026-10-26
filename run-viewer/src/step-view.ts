import { codeHTML, esc } from './code-display.ts';
import { jsonHTML, outputHTML } from './json-view.ts';
import { pathOf, stepKey, type CallStep, type Program, type Step } from './steps.ts';
import type { Bash, Look, Run } from './run.ts';

export const clockText = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));

  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const firstLine = (text: string): string => text.split('\n').find(line => line.trim()) ?? '';

const took = (at: number, end: number | null): string => end != null && end - at >= 100 ? `${((end - at) / 1000).toFixed(1)} s` : '';

const label = (text: string): string => `<span class="lbl">${text}</span>`;

const code = (text: string, previous: string | null = null): string => `<div class="code">${codeHTML(text, previous)}</div>`;

const output = (text: string): string => `<div class="out">${outputHTML(text)}</div>`;

interface Status {
  text: string;
  cls: 'ok' | 'bad' | 'run';
}

/** How a command or program ended; one with no end is running while the run is and was interrupted once it stopped. */
function ended(r: Run, status: string | null): Status {
  if (status == null) return r.status === 'running' ? { text: 'running', cls: 'run' } : { text: 'interrupted', cls: 'bad' };

  return { text: status, cls: status === 'exit 0' || status === 'ended' ? 'ok' : 'bad' };
}

function commandHTML(r: Run, command: Bash): string {
  const { text, cls } = ended(r, command.status);
  const log = command.output ?? command.tail;

  return `${label('ENDED')}<span class="status ${cls}">${esc(text)}</span>${log ? label(command.output == null ? 'OUTPUT (TAIL)' : 'OUTPUT') + output(log) : ''}`;
}

/** A program's source, or a note when the command that ran it already shows it, as a heredoc does. */
function programHTML(r: Run, { execution: x, previous }: Program, command = ''): string {
  const missing = x.end != null ? '(the source was not recorded)' : r.status === 'running' ? '(the source is recorded when the program ends)' : '(the run stopped before the program ended, so its source was not recorded)';
  const status = ended(r, x.end == null ? null : 'ended');

  return `<details class="program"><summary>program ${esc(x.program ?? x.execution)} · <span class="status ${status.cls}">${status.text}</span> ${took(x.at, x.end)}</summary>${x.source == null ? `<p class="none">${missing}</p>` : x.source.trim() && command.includes(x.source.trim()) ? '<p class="none">The source is in the command above.</p>' : code(x.source, previous)}</details>`;
}

const time = (r: Run, at: number): string => `<span class="tm" data-at="${at}">${clockText(at - r.startedAt)}</span>`;

const lookChip = (look: Look): string => `<span class="chip look" data-at="${look.at}" data-image="${look.image}" title="${esc(look.via)}">look · ${esc(look.label || look.via)}</span>`;

const gist = (id: string): string => `<div class="gist" data-gist="${esc(id)}" data-by="summary"></div>`;

function head(r: Run, at: number | null, name: string, line: string, extra: string): string {
  return `<div class="head">${at == null ? '' : time(r, at)}<span class="name">${esc(name)}</span><span class="line">${esc(line)}</span>${extra}</div>`;
}

function callHTML(r: Run, s: CallStep, top: boolean): string {
  const { tool } = s, at = top ? s.at : null, name = tool.index == null ? tool.name : `[${tool.index}] ${tool.name}`;
  const attrs = top ? ` data-at="${s.at}" data-key="${esc(stepKey(s))}"` : '';

  if (s.nested.length) {
    const failed = tool.ok ? '' : '<span class="status bad">failed</span>';

    return `<div class="step call"${attrs}>${head(r, at, name, `${s.nested.length} calls`, failed)}<div class="nested">${s.nested.map(n => callHTML(r, n, false)).join('')}</div></div>`;
  }

  const path = pathOf(tool) || null;
  const line = path ?? (s.code == null ? JSON.stringify(tool.args) : firstLine(s.code));
  const lines = s.code?.split('\n').length ?? 0;
  const more = lines > 1 ? `<span class="more">${path ? `${lines} lines` : `+${lines - 1} lines`}</span>` : '';
  const status: Status | null = s.command ? ended(r, s.command.status) : tool.ok ? null : { text: 'failed', cls: 'bad' };
  const extra = `${more}${status ? `<span class="status ${status.cls}">${esc(status.text)}</span>` : ''}<span class="took">${took(s.command?.at ?? tool.at, s.command ? s.command.end : tool.end)}</span>`;
  const shown = s.code == null ? jsonHTML(tool.args) : code(s.code, s.previous);
  const result = s.command ? commandHTML(r, s.command) : tool.result ? label('RESULT') + output(tool.result) : '';
  const programs = s.programs.length ? label('PROGRAMS') + s.programs.map(p => programHTML(r, p, s.code ?? '')).join('') : '';
  const looks = s.looks.length ? `<div class="chips">${s.looks.map(lookChip).join('')}</div>` : '';

  return `<details class="step call"${attrs} data-call="${esc(tool.id)}"><summary>${head(r, at, name, line, extra)}${looks}${gist(tool.id)}</summary><div class="body expanded">${shown}${programs}${result}</div></details>`;
}

/** The prompt a model call from code sent: the request's `prompt` when it is JSON with one, else the request as it is. */
function promptOf(request: string | null): string {
  try {
    const parsed: { prompt?: string | null } | null = JSON.parse(request ?? 'null');

    return parsed?.prompt ?? request ?? '';
  } catch {
    return request ?? '';
  }
}

const folded = (r: Run, s: Step, name: string, line: string, status: Status | null, body: string): string =>
  `<details class="step call" data-at="${s.at}" data-key="${esc(stepKey(s))}"><summary>${head(r, s.at, name, line, status ? `<span class="status ${status.cls}">${esc(status.text)}</span>` : '')}</summary><div class="body expanded">${body}</div></details>`;

/** One row of the step list: a thought, a user message, a tool call folded to one line with its summary under it, a look chip, or what code did on its own. */
export function stepHTML(r: Run, s: Step): string {
  switch (s.kind) {
    case 'call': return callHTML(r, s, true);
    case 'user': return `<div class="step user row" data-at="${s.at}" data-key="${esc(stepKey(s))}">${time(r, s.at)}<span class="who">user</span><span class="text">${esc(s.text)}</span></div>`;
    case 'words': return `<div class="step thought row" data-at="${s.at}" data-key="${esc(stepKey(s))}">${time(r, s.at)}<div class="body">${s.thinking ? `<div class="th">${esc(s.thinking)}</div>` : ''}${s.text ? `<div class="said">${esc(s.text)}</div>` : ''}</div></div>`;
    case 'look': return `<div class="step row" data-at="${s.at}" data-key="${esc(stepKey(s))}">${time(r, s.at)}${lookChip(s)}</div>`;
    case 'llm': {
      const status: Status | null = s.status === 'ok' ? null : { text: s.status, cls: 'bad' };

      return folded(r, s, 'model call', `${s.alias ?? s.name}: ${firstLine(promptOf(s.prompt))}`, status, `${label('PROMPT')}<pre class="plain">${esc(promptOf(s.prompt))}</pre>${label('ANSWER')}${output(s.answer ?? s.status)}`);
    }

    case 'log': return folded(r, s, 'log', `${s.level} ${s.event}`, s.level === 'error' ? { text: 'error', cls: 'bad' } : null, jsonHTML(s.fields));
    case 'execution': return folded(r, s, 'program', s.program ?? s.execution, null, programHTML(r, { execution: s, previous: null }));
    case 'bash': return folded(r, s, 'bash', firstLine(s.command), ended(r, s.status), code(s.command) + commandHTML(r, s));
  }
}
