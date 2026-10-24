// TypeScript lines as highlighted HTML, marking the new lines when the code revises the previous code.
// Adapted from claude-paint's studio/code-display.js (https://github.com/aliceisjustplaying/claude-paint, MIT, (c) 2026 alice).
(() => {
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KW = new Set('const let var function return if else for while do of in await async new import from export as type interface class extends implements throw try catch finally break continue switch case default typeof instanceof void null undefined true false this yield delete'.split(' '));
const TOKEN = /(\/\/.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`?)|\b(\d+(?:\.\d+)?(?:e-?\d+)?)\b|(\b[A-Za-z_$][\w$]*)(?=\s*\()|(\b[A-Za-z_$][\w$]*\b)/g;

function hl(line) {
  let out = '', last = 0, m;
  TOKEN.lastIndex = 0;

  while ((m = TOKEN.exec(line))) {
    out += esc(line.slice(last, m.index));
    const t = esc(m[0]);
    out += m[1] ? `<span class="c">${t}</span>` : m[2] ? `<span class="s">${t}</span>` : m[3] ? `<span class="n">${t}</span>`
      : m[4] ? (KW.has(m[4]) ? `<span class="k">${t}</span>` : `<span class="f">${t}</span>`)
      : KW.has(m[5]) ? `<span class="k">${t}</span>` : /^[A-Z]/.test(m[5]) ? `<span class="m">${t}</span>` : t;
    last = m.index + m[0].length;

    if (!m[0].length) TOKEN.lastIndex++;
  }

  return out + esc(line.slice(last));
}

function diffLines(before, after) {
  if (before == null) return new Set();
  const old = new Set(before.split('\n').filter(line => line.trim()));

  if (!after.split('\n').some(line => old.has(line))) return new Set();
  const changed = new Set();
  after.split('\n').forEach((line, i) => { if (!old.has(line) && line.trim()) changed.add(i); });

  return changed;
}

function codeHTML(code, before) {
  const changed = diffLines(before, code);

  return code.split('\n').map((line, i) =>
    `<div class="code-line${changed.has(i) ? ' new' : ''}"><span class="ln">${i + 1}</span><span class="src">${hl(line) || ' '}</span></div>`).join('');
}

self.CodeDisplay = { esc, codeHTML };
})();
