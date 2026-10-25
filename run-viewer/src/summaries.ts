import { codeHTML, esc } from './code-display.ts';
import type { Json, Run, Summaries, Summary, Tool } from './run.ts';

const clock = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));

  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const isRecord = (value: Json | undefined): value is { readonly [key: string]: Json } => value instanceof Object && !Array.isArray(value);

const field = (value: Json | undefined, name: string): Json | undefined => isRecord(value) ? value[name] : undefined;

const isFileTool = (path: string) => (m: Run['moments'][number]): m is Tool => m.kind === 'tool' && (m.name === 'write' || m.name === 'edit') && field(m.args, 'path') === path;

function editText(args: Json): string {
  const edits = field(args, 'edits');
  const list = Array.isArray(edits) ? edits : [args];

  return list.map(edit => `- ${String(field(edit, 'oldText') ?? '')}\n+ ${String(field(edit, 'newText') ?? '')}`).join('\n\n');
}

/** What the agent last wrote to `path` in a window: the file it wrote, marked against the version before, or the edit it made. */
export function writtenCode(r: Run, path: string, start: number, end: number): { text: string; previous: string | undefined } | null {
  const writes = r.moments.filter(isFileTool(path));
  const index = writes.findLastIndex(m => m.end > start && m.end <= end);
  const last = writes[index];

  if (last === undefined) return null;

  if (last.name === 'edit') return { text: editText(last.args), previous: undefined };
  const before = writes.slice(0, index).findLast(m => m.name === 'write');

  return { text: String(field(last.args, 'content') ?? ''), previous: before === undefined ? undefined : String(field(before.args, 'content') ?? '') };
}

const baseName = (path: string): string => path.split('/').at(-1) ?? path;

/** The raw evidence a summary links to, as chips that jump to each moment. */
function evidenceHTML(r: Run, s: Summary): string {
  const at = (pick: (m: Run['moments'][number]) => boolean): number | undefined => r.moments.find(pick)?.at;
  const chip = (when: number | undefined, text: string): string => when === undefined ? '' : `<span class="chip" data-at="${when}">${esc(text)}</span>`;
  const looks = r.moments.filter(m => m.kind === 'look' && m.at > s.start && m.at <= s.end && s.links.frames.includes(m.image));

  return [
    ...s.links.bash.map(id => chip(at(m => m.kind === 'bash' && m.id === id), `bash ${id}`)),
    ...s.links.executions.map(x => chip(at(m => m.kind === 'execution' && m.execution === x), `program ${x}`)),
    ...looks.map((look, i) => chip(look.at, `look ${i + 1}`)),
  ].join('');
}

function filesHTML(r: Run, s: Summary): string {
  return s.files.map(file => {
    const code = writtenCode(r, file.path, s.start, s.end);
    const body = code ? `<div class="sumcode">${codeHTML(code.text, code.previous)}</div>` : '';

    return `<details class="file"><summary><span class="path" title="${esc(file.path)}">${esc(baseName(file.path))}</span> ${esc(file.intent)}</summary>${body}</details>`;
  }).join('');
}

/** One summary: its time span, which jumps to its start, its text, the files it names with their code on click, and its evidence. */
export function summaryHTML(r: Run, s: Summary): string {
  const span = `<span class="tm" data-at="${s.start}">${clock(s.start - r.startedAt)}–${clock(s.end - r.startedAt)}</span>`;

  return `<div class="sum" data-start="${s.start}" data-end="${s.end}">${span}<div class="text">${esc(s.text)}</div>${filesHTML(r, s)}<div class="ev">${evidenceHTML(r, s)}</div></div>`;
}

/** The line that says the text is a model's summary, with the run's summary spend and what is still to come. */
export function statusText(s: Summaries): string {
  const tokens = `${((s.spend.inputTokens + s.spend.outputTokens) / 1000).toFixed(1)}k of ${(s.capTokens / 1000).toFixed(0)}k tokens`;
  const state = s.state === 'off' ? 'summaries off: no endpoint' : s.state === 'capped' ? `token cap reached, ${s.pending} not summarized` : s.pending ? `${s.pending} to come` : '';
  const error = s.error ? `last call failed: ${s.error}` : '';

  return [`summaries by ${s.model}, not the agent`, `${s.spend.calls} calls`, tokens, state, error].filter(Boolean).join(' · ');
}
