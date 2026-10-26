// TypeScript lines as highlighted HTML, marking the new lines when the code revises the previous code.
// Adapted from claude-paint's studio/code-display.js (https://github.com/aliceisjustplaying/claude-paint, MIT, (c) 2026 alice).

const ENTITIES = new Map([['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;'], ['"', '&quot;'], ["'", '&#39;']]);

const KW = new Set('const let var function return if else for while do of in await async new import from export as type interface class extends implements throw try catch finally break continue switch case default typeof instanceof void null undefined true false this yield delete'.split(' '));

const TOKEN = /(\/\/.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`?)|\b(\d+(?:\.\d+)?(?:e-?\d+)?)\b|(\b[A-Za-z_$][\w$]*)(?=\s*\()|(\b[A-Za-z_$][\w$]*\b)/g;

export const esc = (s: string): string => s.replace(/[&<>"']/g, c => ENTITIES.get(c) ?? c);

const span = (cls: string, html: string): string => `<span class="${cls}">${html}</span>`;

function tokenHTML(match: RegExpExecArray): string {
  const [text, comment, string, number, call, word] = match, html = esc(text);

  if (comment) return span('c', html);

  if (string) return span('s', html);

  if (number) return span('n', html);

  if (call) return span(KW.has(call) ? 'k' : 'f', html);

  if (word && KW.has(word)) return span('k', html);

  return word && /^[A-Z]/.test(word) ? span('m', html) : html;
}

function hl(line: string): string {
  let out = '', last = 0;

  for (const match of line.matchAll(TOKEN)) {
    out += esc(line.slice(last, match.index)) + tokenHTML(match);
    last = match.index + match[0].length;
  }

  return out + esc(line.slice(last));
}

function diffLines(before: string | null | undefined, after: string): Set<number> {
  if (before == null) return new Set();
  const old = new Set(before.split('\n').filter(line => line.trim()));
  const lines = after.split('\n');

  if (!lines.some(line => old.has(line))) return new Set();

  return new Set(lines.flatMap((line, i) => !old.has(line) && line.trim() ? [i] : []));
}

export function codeHTML(code: string, before?: string | null): string {
  const changed = diffLines(before, code);

  return code.split('\n').map((line, i) =>
    `<div class="code-line${changed.has(i) ? ' new' : ''}"><span class="ln">${i + 1}</span><span class="src">${hl(line) || ' '}</span></div>`).join('');
}
