import * as ArenaMap from './arena-map.ts';
import { codeHTML, esc } from './code-display.ts';
import { CODE, type Code, codePane } from './code-pane.ts';
import { byId, fetchJson, within } from './dom.ts';
import { papercutHTML } from './papercut-list.ts';
import { statusText, summaryHTML } from './summaries.ts';
import type { Box } from './arena-map.ts';
import type { Bash, Json, Kind, Moment, MomentOf, Papercut, Run, RunSummary, Summaries, Summary } from './run.ts';

const who = byId('who', HTMLButtonElement), picker = byId('picker', HTMLDivElement), words = byId('words', HTMLDivElement);

const code = byId('code', HTMLDivElement), out = byId('out', HTMLPreElement), codemeta = byId('codemeta', HTMLSpanElement);

const img = byId('img', HTMLImageElement), nopic = byId('nopic', HTMLSpanElement), cap = byId('cap', HTMLSpanElement), inset = byId('inset', HTMLDivElement);

const client = byId('client', HTMLDivElement), views = byId('views', HTMLDivElement), track = byId('track', HTMLDivElement);

const pathCanvas = byId('path', HTMLCanvasElement), pathpane = byId('pathpane', HTMLElement), pathkey = byId('pathkey', HTMLDivElement);

const tabs = byId('tabs', HTMLSpanElement), intentPane = byId('intent', HTMLDivElement), storyPane = byId('story', HTMLDivElement), papercutPane = byId('papercuts', HTMLDivElement), summeta = byId('summeta', HTMLSpanElement);

const play = byId('play', HTMLButtonElement), speed = byId('speed', HTMLSelectElement), lives = byId('lives', HTMLDivElement), live = byId('live', HTMLSpanElement);

const clockText = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));

  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const frameUrl = (run: Run, name: string): string => `/api/runs/${encodeURIComponent(run.id)}/frames/${name}`;

const clientFrameUrl = (run: Run, name: string): string => `/api/runs/${encodeURIComponent(run.id)}/client-frames/${name}`;

const summarize = (v: Json | undefined): string => v == null ? '' : v instanceof Object ? JSON.stringify(v, null, 1) : String(v);

const firstLine = (text: string): string => text.split('\n')[0] ?? '';

let run: Run | null = null, etag: string | null = null, t = 0, playing = false, following = false, lastFrameAt: number | null = null, lastClientAt: number | null = null;

const journal: HTMLElement[] = [];

const isOneOf = <K extends Kind>(m: Moment, kinds: readonly K[]): m is MomentOf<K> => kinds.some(kind => kind === m.kind);

function end(r: Run): number { return r.endedAt ?? Math.max(Date.now(), r.moments.at(-1)?.at ?? r.startedAt); }

function lastBefore<K extends Kind>(r: Run, kinds: readonly K[], at: number): MomentOf<K> | null {
  let found: MomentOf<K> | null = null;

  for (const m of r.moments) {
    if (m.at > at) break;

    if (isOneOf(m, kinds)) found = m;
  }

  return found;
}

function before<K extends Kind>(r: Run, kind: K, at: number): MomentOf<K>[] { return r.moments.filter((m): m is MomentOf<K> => isOneOf(m, [kind]) && m.at <= at); }

async function showPicker(): Promise<void> {
  const runs = await fetchJson<RunSummary[]>('/api/runs');

  const rows = runs.map(r => {
    const size = r.frameSize ? `${r.frameSize.width}x${r.frameSize.height}` : '';
    const result = r.done ? `done ${clockText((r.timeToDoneS ?? 0) * 1000)}` : r.end ?? '';

    return `<tr class="run${run && r.id === run.id ? ' on' : ''}" data-id="${esc(r.id)}"><td>${new Date(r.startedAt).toLocaleString()}</td><td class="id">${esc(r.id)}</td>
      <td>${esc(r.task ?? r.objective ?? '')}</td><td>${esc(r.set ?? '')}</td><td>${size}</td><td>${r.status === 'running' ? '<span class="lv">LIVE</span>' : esc(result)}</td></tr>`;
  }).join('');

  picker.innerHTML = `<table><tr><th>STARTED</th><th>RUN</th><th>TASK</th><th>SET</th><th>FRAME</th><th>RESULT</th></tr>${rows}</table>`;
  picker.hidden = false;
}

who.onclick = () => { if (picker.hidden) void showPicker(); else picker.hidden = true; };

picker.onclick = e => {
  const row = e.target instanceof Element ? e.target.closest('tr.run') : null;

  if (row instanceof HTMLElement && row.dataset.id) { picker.hidden = true; void openRun(row.dataset.id, null); }
};

async function openRun(id: string, atSeconds: number | null): Promise<void> {
  const url = new URL(location.href); url.searchParams.set('run', id); url.searchParams.delete('t'); history.replaceState(null, '', url);
  run = null; etag = null; playing = false; summaries = null; shownSummaries = null; shownPapercuts = null;
  const opened = await load(id);
  void loadSummaries(id);
  void loadPapercuts(id);
  t = atSeconds == null ? (opened.status === 'running' ? end(opened) : opened.startedAt) : opened.startedAt + atSeconds * 1000;
  following = opened.status === 'running' && atSeconds == null;
  render();
}

/** The run, fetched again unless it is unchanged since the last fetch. */
async function load(id: string): Promise<Run> {
  const res = await fetch(`/api/runs/${encodeURIComponent(id)}`, { headers: etag ? { 'If-None-Match': etag } : {} });

  if (res.status === 304 && run) return run;
  etag = res.headers.get('ETag');
  const fresh: Run = await res.json();
  run = fresh;
  buildRun(fresh);

  return fresh;
}

let pathBox: Box | null = null, pathDrawnAt: number | null = null, pathMap: ArenaMap.ArenaMap | null = null;

const JUMP_BLOCKS = 4;  // a longer step between samples is a teleport (a respawn), not walking, so the line breaks there

function buildRun(r: Run): void {
  const ev = r.evaluator;
  within(who, '.t', HTMLSpanElement).textContent = r.id;
  const size = r.frameSize ? `${r.frameSize.width}x${r.frameSize.height}` : '';
  within(who, '.m', HTMLSpanElement).textContent = [r.objective, r.model, r.set, size].filter(Boolean).join(' · ') + ' ▾';
  const badge = byId('badge', HTMLSpanElement);
  badge.textContent = r.status === 'running' ? 'LIVE' : 'REPLAY';
  badge.className = r.status === 'running' ? 'live' : 'replay';
  journal.length = 0;
  words.innerHTML = '';

  for (const m of r.moments) {
    const node = wordNode(m);

    if (!node) continue;
    node.dataset.at = String(m.at); node.hidden = true;
    const time = document.createElement('span'); time.className = 'tm'; time.textContent = clockText(m.at - r.startedAt);
    node.prepend(time);
    words.append(node); journal.push(node);
  }

  const span = end(r) - r.startedAt;
  const pos = (at: number): string => `${Math.min(100, Math.max(0, (at - r.startedAt) / span * 100))}%`;
  track.querySelectorAll('.tick, .mark, .clients').forEach(n => n.remove());

  const add = (cls: string, at: number, text?: string): void => {
    const n = document.createElement('div'); n.className = cls; n.style.left = pos(at);

    if (text) n.textContent = text;
    n.title = clockText(at - r.startedAt) + (text ? ` ${text}` : ''); track.append(n);
  };

  for (const m of r.moments) {
    if (m.kind === 'turn') add('tick', m.at);
    else if (m.kind === 'look') add('tick look', m.at);
    else if (isOneOf(m, CODE)) add('tick code', m.at);
  }

  const clients = r.moments.filter(m => m.kind === 'client');
  const first = clients[0], last = clients.at(-1);
  client.hidden = !clients.length; views.classList.toggle('two', clients.length > 0);

  if (first && last) {
    const strip = document.createElement('div'); strip.className = 'clients'; strip.title = 'client frames the evaluator recorded';
    strip.style.left = pos(first.at); strip.style.width = `calc(${pos(last.at)} - ${pos(first.at)})`; track.append(strip);
  }

  let lastMark = -1;

  for (const ms of ev?.milestones ?? []) {
    const at = (ms.at - r.startedAt) / span;
    add(`mark${at > 0.9 ? ' end' : ''}${at - lastMark < 0.08 ? ' low' : ''}`, ms.at, ms.name.replaceAll('_', ' '));
    lastMark = at - lastMark < 0.08 ? -1 : at;
  }

  byId('evaluator', HTMLDivElement).hidden = !ev;
  const positions = ev?.track;
  pathpane.hidden = !positions;
  within(document, 'main', HTMLElement).classList.toggle('mapped', !!positions);
  pathBox = positions ? ArenaMap.bounds([], positions.samples) : null;
  pathDrawnAt = null;

  if (positions) pathkey.innerHTML = `feet every ${positions.sampleS} s · ${positions.samples.length} samples<br><span class="start">● start</span> ■ end <span class="death">✕ death</span> <span class="ms">◆ milestone</span> ○ now · click to jump`;
}

function sampleAt(samples: readonly { at: number }[], at: number): number {
  let lo = 0, hi = samples.length - 1, found = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;

    if ((samples[mid]?.at ?? Infinity) <= at) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }

  return found;
}

function renderPath(r: Run, at: number): void {
  const ev = r.evaluator, positions = ev?.track;

  if (!ev || !positions || !pathBox || pathDrawnAt === at) return;
  pathDrawnAt = at;
  const map = pathMap = ArenaMap.frame(pathCanvas, pathBox), { ctx } = map, samples = positions.samples;

  if (ev.region) ArenaMap.region(map, ev.region);
  const now = sampleAt(samples, at);

  const line = (from: number, to: number, color: string, width: number): void => {
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineJoin = 'round'; ctx.beginPath();

    for (let i = from; i <= to; i++) {
      const s = samples[i], p = samples[i - 1];

      if (!s) continue;

      if (i === from || !p || Math.hypot(s.x - p.x, s.z - p.z) > JUMP_BLOCKS) ctx.moveTo(map.x(s.x), map.z(s.z));
      else ctx.lineTo(map.x(s.x), map.z(s.z));
    }

    ctx.stroke();
  };

  line(Math.max(0, now), samples.length - 1, '#3a3a46', 1);

  if (now >= 0) line(0, now, '#c792ea', 2);

  const mark = (i: number, draw: (x: number, z: number) => void): void => {
    const s = samples[i];

    if (s) draw(map.x(s.x), map.z(s.z));
  };

  mark(0, (x, z) => { ctx.fillStyle = '#8fcf8a'; ctx.beginPath(); ctx.arc(x, z, 5, 0, 7); ctx.fill(); });
  mark(samples.length - 1, (x, z) => { ctx.strokeStyle = '#f0f0f2'; ctx.lineWidth = 2; ctx.strokeRect(x - 5, z - 5, 10, 10); });
  const labels: { x: number; y: number }[] = [];

  for (const ms of ev.milestones) mark(sampleAt(samples, ms.at), (x, z) => {
    ctx.fillStyle = ms.at <= at ? '#c792ea' : '#5b4a6e'; ctx.beginPath(); ctx.moveTo(x, z - 6); ctx.lineTo(x + 5, z); ctx.lineTo(x, z + 6); ctx.lineTo(x - 5, z); ctx.fill();
    let y = z + 3;

    while (labels.some(l => Math.abs(l.x - x) < 90 && Math.abs(l.y - y) < 11)) y += 11;
    labels.push({ x, y });
    ctx.font = '10px ui-monospace, Menlo, monospace'; ctx.textAlign = 'left'; ctx.fillText(ms.name.replaceAll('_', ' '), x + 8, y);
  });

  for (const death of positions.deaths) mark(sampleAt(samples, death), (x, z) => {
    ctx.strokeStyle = '#e0564f'; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.moveTo(x - 5, z - 5); ctx.lineTo(x + 5, z + 5); ctx.moveTo(x + 5, z - 5); ctx.lineTo(x - 5, z + 5); ctx.stroke();
  });
  mark(now, (x, z) => { ctx.fillStyle = '#f0f0f2'; ctx.strokeStyle = '#0b0b0d'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(x, z, 6, 0, 7); ctx.fill(); ctx.stroke(); });
}

/** The prompt a model call from code sent: the request's `prompt` when it is JSON with one, else the request as it is. */
function promptOf(request: string | null): string | null {
  try {
    const parsed: { prompt?: string | null } | null = JSON.parse(request ?? 'null');

    return parsed?.prompt ?? request;
  } catch {
    return request;
  }
}

function wordNode(m: Moment): HTMLElement | null {
  const div = (cls: string, html = ''): HTMLDivElement => {
    const n = document.createElement('div');
    n.className = `w ${cls}`;
    n.innerHTML = html;

    return n;
  };

  const chip = (cls: string, text: string): string => `<span class="chip ${cls}" data-at="${m.at}">${esc(text)}</span>`;

  const details = (summary: string, body: string): HTMLDetailsElement => {
    const n = document.createElement('details'); n.className = 'w';
    n.innerHTML = `<summary>${summary}</summary><pre>${esc(body)}</pre>`;

    return n;
  };

  switch (m.kind) {
    case 'user': {
      const n = div('user');
      n.append(m.text);

      return n;
    }

    case 'words': return div(m.text ? '' : 'th', (m.thinking && m.text ? `<div class="w th">${esc(m.thinking)}</div>` : '') + esc(m.text || m.thinking));
    case 'eval': return div('', chip(m.ok ? '' : 'fail', `repl_eval${m.takeControl ? ' (control)' : ''}: ${firstLine(m.code)}`));
    case 'look': return div('', chip('look', `${m.via}: ${m.label}`));
    case 'log': return div('', chip(m.level === 'error' ? 'fail' : '', `${m.level} ${m.event}`) + ` <span>${esc(m.execution ?? '')} ${esc(JSON.stringify(m.fields))}</span>`);
    case 'job': return div('', chip(m.state === 'failed' ? 'fail' : '', `job ${m.program ?? m.job}: ${m.state}`));
    case 'execution': return div('', chip('', `execution ${m.program ?? m.execution}${m.bash == null ? '' : ` · bash ${m.bash}`}`));
    case 'tool': {
      const n = details(chip(m.ok ? '' : 'fail', `${m.index == null ? '' : `[${m.index}] `}${m.name} ${JSON.stringify(m.args)}`), m.result);

      if (m.batch != null) n.classList.add('nested');

      return n;
    }

    case 'llm': return details(chip(m.status === 'ok' ? '' : 'fail', `${m.name} (${m.alias}): ${promptOf(m.prompt) ?? ''}`), m.answer ?? m.status);
    case 'bash': case 'frame': case 'client': case 'turn': return null;
  }
}

const STREAMS = ['stdout', 'stderr', 'log'] as const;

const section = (label: string, text: string, cls = ''): string => `<span class="lbl">${label}</span>\n${cls ? `<span class="${cls}">${esc(text)}</span>` : esc(text)}`;

function bashOutput(m: Bash): string[] {
  const parts = m.status ? [section('ENDED', m.status, m.status === 'exit 0' ? '' : 'err')] : [];
  const output = m.output ?? m.tail;

  if (output) parts.push(section(m.output == null ? 'OUTPUT (TAIL)' : 'OUTPUT', output));

  return parts;
}

function codeOutput(r: Run, m: Code): string[] {
  switch (m.kind) {
    case 'eval': {
      const parts: string[] = [];

      if (m.logs?.length) parts.push('<span class="lbl">LOGS</span>\n' + m.logs.map(l => `<span class="log">${esc(summarize(l))}</span>`).join('\n'));

      if (m.error) parts.push(section('ERROR', summarize(m.error), 'err'));
      parts.push(section('RESULT', summarize(m.result)));

      return parts;
    }

    case 'job': {
      const parts = m.endReason ? [section('ENDED', m.endReason, 'err')] : [];

      for (const stream of STREAMS) {
        const text = m[stream];

        if (text) parts.push(section(stream.toUpperCase(), text));
      }

      return parts;
    }

    case 'bash': return bashOutput(m);
    case 'execution': {
      const command = r.moments.find((x): x is Bash => x.kind === 'bash' && x.id === m.bash);

      return command ? [section(`BASH ${command.id}`, command.command), ...bashOutput(command)] : [];
    }
  }
}

/** The code a moment shows, and the code before it that it revises: the previous run of the same program, or the previous code of its kind. */
function codeTitle(m: Code): string {
  switch (m.kind) {
    case 'eval': return `repl_eval${m.takeControl ? ' · takeControl' : ''}`;
    case 'job': return `job ${esc(m.program ?? m.job)}`;
    case 'bash': return `bash ${m.id}${m.mode === 'async' ? ' · async' : ''}`;
    case 'execution': return `execution ${esc(m.execution)} · ${esc(m.program ?? '?')}${m.bash == null ? '' : ` · bash ${m.bash}`}`;
  }
}

/** The moment and code the pane shows now, so it is drawn again only when either changes, as when an execution's source arrives. */
let shownCode: string | null = null;

function renderCode(r: Run, at: number): void {
  const pane = codePane(r, at);

  if (!pane) {
    code.innerHTML = ''; out.textContent = ''; codemeta.textContent = ''; shownCode = null;

    return;
  }

  const { moment: m, running, status } = pane;
  const key = `${m.kind} ${m.at}\0${pane.text}\0${pane.previous ?? ''}`;

  if (shownCode !== key) {
    code.innerHTML = codeHTML(pane.text, pane.previous ?? undefined);
    shownCode = key;
  }

  const took = m.end != null ? ` · ${((m.end - m.at) / 1000).toFixed(1)} s` : '';
  const good = ['ok', 'running', 'done', 'ended', 'exit 0', 'finished'].includes(status);
  codemeta.innerHTML = `${codeTitle(m)} ${pane.index + 1}/${pane.count} · <span class="${good ? 'ok' : 'bad'}">${esc(status)}</span>${took}`;
  out.innerHTML = (running ? ['<span class="lbl">RUNNING</span>'] : codeOutput(r, m)).join('\n\n');
}

function renderView(r: Run, at: number): void {
  const m = lastBefore(r, ['look', 'frame'], at);
  nopic.hidden = !!m; img.hidden = !m; cap.hidden = !m;

  if (!m) {
    inset.hidden = true;

    return;
  }

  if (lastFrameAt !== m.at) { img.src = frameUrl(r, m.image); lastFrameAt = m.at; }

  const look = m.kind === 'look' ? m : lastBefore(r, ['look'], at);
  cap.className = m.kind === 'look' ? 'look' : '';
  cap.textContent = m.kind === 'look' ? `the agent looked at this · ${m.via}${m.via === 'read' ? ` ${m.label}` : ''}` : `newest observed frame · ${clockText(m.at - r.startedAt)} · the model did not see it`;
  inset.hidden = m.kind === 'look' || !look;

  if (look && m.kind !== 'look') {
    const insetImg = within(inset, 'img', HTMLImageElement), src = frameUrl(r, look.image);

    if (!insetImg.src.endsWith(src)) insetImg.src = src;
  }
}

function renderClient(r: Run, at: number): void {
  const m = lastBefore(r, ['client'], at), clientImg = within(client, 'img', HTMLImageElement);
  clientImg.hidden = !m; within(client, '.nopic', HTMLSpanElement).hidden = !!m;

  if (m && lastClientAt !== m.at) { clientImg.src = clientFrameUrl(r, m.image); lastClientAt = m.at; }

  within(client, '.cap span', HTMLSpanElement).textContent = m ? clockText(m.at - r.startedAt) : '';
}

function renderWords(at: number): void {
  const atBottom = words.scrollHeight - words.scrollTop - words.clientHeight < 40;
  let changed = false;

  for (const node of journal) {
    const hide = Number(node.dataset.at) > at;

    if (node.hidden !== hide) { node.hidden = hide; changed = true; }
  }

  if (changed && (atBottom || playing || following)) words.scrollTop = words.scrollHeight;
}

function doing(m: MomentOf<'eval' | 'job' | 'bash' | 'execution' | 'tool' | 'look' | 'llm' | 'words'>): string {
  switch (m.kind) {
    case 'words': return firstLine(m.text || m.thinking);
    case 'eval': return 'repl_eval ' + firstLine(m.code);
    case 'bash': return 'bash ' + firstLine(m.command);
    case 'tool': case 'llm': return m.name;
    case 'look': return m.via;
    case 'job': case 'execution': return m.program ?? m.kind;
  }
}

function renderStats(r: Run, at: number): void {
  const spent = [...before(r, 'turn', at), ...before(r, 'llm', at)];
  const turns = before(r, 'turn', at).length, calls = before(r, 'llm', at).length;
  const cost = spent.reduce((sum, m) => sum + (m.cost || 0), 0);
  const tokens = spent.reduce((sum, m) => sum + Object.values(m.tokens || {}).reduce((a, b) => a + b, 0), 0);
  byId('stats', HTMLDivElement).innerHTML = `<span>turns <b>${turns}</b></span><span>model calls <b>${calls}</b></span><span>tokens <b>${(tokens / 1000).toFixed(0)}k</b></span><span>spend <b>$${cost.toFixed(2)}</b></span>`;
  const now = lastBefore(r, ['eval', 'job', 'bash', 'execution', 'tool', 'look', 'llm', 'words'], at);
  byId('doing', HTMLDivElement).textContent = now ? `${clockText(now.at - r.startedAt)} ${doing(now)}` : '';
}

function renderEvaluator(r: Run, at: number): void {
  const ev = r.evaluator;

  if (!ev) return;
  const milestones = ev.milestones.map(ms => `<span class="ms${ms.at <= at ? ' got' : ''}">${esc(ms.name)} ${clockText(ms.at - r.startedAt)}</span>`).join(' ');
  const outcome = ev.done ? `done in ${clockText((ev.timeToDoneS ?? 0) * 1000)}` : `ended: ${ev.end}`;
  byId('evaluator', HTMLDivElement).innerHTML = `<span class="lbl">EVALUATOR · NOT SEEN BY THE AGENT</span><span>${esc(ev.task)} · ${esc(ev.set ?? '')} · ${outcome} · deaths ${ev.deaths ?? '?'}${ev.leftRegionS != null ? ` · left region at ${clockText(ev.leftRegionS * 1000)}` : ''}${ev.pausedS ? ` · paused ${ev.pausedS} s` : ''}</span>${milestones}`;
}

function render(): void {
  if (!run) return;
  const last = end(run);
  t = Math.min(Math.max(t, run.startedAt), last);
  const pct = `${(t - run.startedAt) / (last - run.startedAt) * 100}%`;
  byId('head', HTMLDivElement).style.left = pct; within(track, '.fill', HTMLDivElement).style.width = pct;
  byId('clock', HTMLSpanElement).textContent = `${clockText(t - run.startedAt)} / ${clockText(last - run.startedAt)}`;
  play.textContent = playing ? '❚❚' : '▶';
  renderCode(run, t); renderSummaries(t); renderView(run, t); renderClient(run, t); renderWords(t); renderStats(run, t); renderEvaluator(run, t); renderPath(run, t);
}

type Tab = 'code' | 'intent' | 'story' | 'papercuts';

type SummaryTab = 'intent' | 'story';

let summaries: Summaries | null = null, shownSummaries: string | null = null, tab: Tab = 'code';

const summaryPanes: Record<SummaryTab, HTMLDivElement> = { intent: intentPane, story: storyPane };

const EMPTY: Record<SummaryTab, string> = {
  intent: 'No intent lines yet: one comes for each 10 tool calls and at least 30 s of activity, and one when the run ends.',
  story: 'No story yet: a paragraph comes when a program run ends, a user message or event arrives, or after 8 model turns, at most one a minute.',
};

async function loadSummaries(id: string): Promise<void> {
  const fresh = await fetchJson<Summaries>(`/api/runs/${encodeURIComponent(id)}/summaries`);
  const text = JSON.stringify(fresh);

  if (!run || run.id !== id || text === shownSummaries) return;
  summaries = fresh; shownSummaries = text;
  const shown = run;
  const list = (items: Summary[], pane: SummaryTab): string => items.length ? items.map(s => summaryHTML(shown, s)).join('') : `<p class="none">${EMPTY[pane]}</p>`;
  intentPane.innerHTML = list(fresh.intents, 'intent'); storyPane.innerHTML = list(fresh.stories, 'story');
  summeta.textContent = statusText(fresh);
  render();
}

let shownPapercuts: string | null = null;

const papercutTime = (r: Run, item: Papercut): string => `<span class="tm" data-at="${r.startedAt + item.offsetS * 1000}">${clockText(item.offsetS * 1000)}</span>`;

async function loadPapercuts(id: string): Promise<void> {
  const items = await fetchJson<Papercut[]>(`/api/papercuts?run=${encodeURIComponent(id)}`);
  const text = JSON.stringify(items);

  if (!run || run.id !== id || text === shownPapercuts) return;
  const shown = run;
  shownPapercuts = text;
  papercutPane.innerHTML = items.length ? items.toReversed().map(item => papercutHTML(item, papercutTime(shown, item))).join('') : '<p class="none">No papercuts filed in this run.</p>';
  within(tabs, '[data-tab=papercuts]', HTMLButtonElement).textContent = items.length ? `Papercuts ${items.length}` : 'Papercuts';
}

function showTab(next: Tab): void {
  tab = next;

  for (const b of tabs.querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === next);
  code.hidden = out.hidden = codemeta.hidden = next !== 'code';
  intentPane.hidden = next !== 'intent'; storyPane.hidden = next !== 'story'; papercutPane.hidden = next !== 'papercuts'; summeta.hidden = next === 'code' || next === 'papercuts';

  if (run) render();
}

tabs.onclick = e => {
  const b = e.target instanceof HTMLButtonElement ? e.target : null;

  if (b?.dataset.tab === 'code' || b?.dataset.tab === 'intent' || b?.dataset.tab === 'story' || b?.dataset.tab === 'papercuts') showTab(b.dataset.tab);
};

/** Summaries after the playhead are dimmed, the one it is inside is marked and kept in view. */
function renderSummaries(at: number): void {
  if (tab === 'code' || tab === 'papercuts') return;
  const pane = summaryPanes[tab];
  let now: HTMLElement | null = null;

  for (const n of pane.querySelectorAll<HTMLElement>('.sum')) {
    const start = Number(n.dataset.start), end = Number(n.dataset.end);
    n.classList.toggle('future', start >= at);
    const inside = start < at && at <= end;

    if (inside && !n.classList.contains('now')) now = n;
    n.classList.toggle('now', inside);
  }

  now?.scrollIntoView({ block: 'nearest' });
}

for (const pane of [...Object.values(summaryPanes), papercutPane]) pane.onclick = e => {
  const n = e.target instanceof Element ? e.target.closest('.tm, .chip') : null;

  if (n instanceof HTMLElement && n.dataset.at) seekTo(Number(n.dataset.at));
};

function seekTo(at: number): void {
  if (!run) return;
  t = at; following = run.status === 'running' && at >= end(run) - 1000; render();
}

const seekAtPointer = (e: PointerEvent): void => {
  if (!run) return;
  const box = track.getBoundingClientRect();
  seekTo(run.startedAt + (e.clientX - box.left) / box.width * (end(run) - run.startedAt));
};

track.onpointerdown = e => {
  if (!run) return;
  track.setPointerCapture(e.pointerId); seekAtPointer(e); track.onpointermove = seekAtPointer;
};

track.onpointerup = () => { track.onpointermove = null; };

words.onclick = e => {
  const n = e.target instanceof Element ? e.target.closest('[data-at]') : null;

  if (n instanceof HTMLElement && (n.classList.contains('tm') || n.classList.contains('chip'))) {
    e.preventDefault(); seekTo(Number(n.dataset.at) || Number(n.parentElement?.dataset.at));
  }
};

pathCanvas.onclick = e => {
  const samples = run?.evaluator?.track?.samples, first = samples?.[0];

  if (!samples || !first || !pathMap) return;
  const box = pathCanvas.getBoundingClientRect();
  const block = pathMap.toBlock(e.clientX - box.left, e.clientY - box.top);
  const nearest = samples.reduce((best, s) => Math.hypot(s.x - block.x, s.z - block.z) < Math.hypot(best.x - block.x, best.z - block.z) ? s : best, first);
  seekTo(nearest.at);
};

addEventListener('resize', () => {
  pathDrawnAt = null;

  if (run) render();
});

play.onclick = () => {
  if (!run) return;

  if (!playing && t >= end(run)) t = run.startedAt;
  playing = !playing; render();
};

document.onkeydown = e => { if (e.key === ' ' && e.target === document.body) { e.preventDefault(); play.click(); } };

let lastTick = performance.now();

function tick(now: number): void {
  const dt = now - lastTick; lastTick = now;

  if (run && playing) {
    t += dt * Number(speed.value);

    if (t >= end(run)) { t = end(run); playing = run.status === 'running'; following = run.status === 'running'; }

    render();
  } else if (run && following) { t = end(run); render(); }

  requestAnimationFrame(tick);
}

requestAnimationFrame(tick);

setInterval(() => {
  if (run && run.status === 'running') void loadPapercuts(run.id);

  if (run && summaries?.state === 'on' && (summaries.pending > 0 || run.status === 'running')) void loadSummaries(run.id);
}, 3000);

setInterval(async () => {
  if (!run || (run.status !== 'running' && run.evaluator)) return;
  const shown = run;

  if (await load(shown.id) !== shown) render();
}, 2000);

const liveSrc = (name: string): string => `/api/sets/${encodeURIComponent(name)}/live`;

function toggleLive(button: HTMLButtonElement, name: string): void {
  const shown = lives.querySelector(`figure[data-set="${CSS.escape(name)}"]`);
  button.classList.toggle('on', !shown);

  if (shown) {
    shown.querySelector('img')?.removeAttribute('src'); shown.remove();

    return;
  }

  const figure = document.createElement('figure'); figure.dataset.set = name;
  figure.innerHTML = `<img alt="" src="${liveSrc(name)}"><figcaption>LIVE · ${esc(name)} · NOT SEEN BY THE AGENT</figcaption>`;
  lives.append(figure);
}

void fetchJson<string[]>('/api/sets').then(sets => {
  live.append(...sets.map(name => {
    const b = document.createElement('button');
    b.dataset.set = name; b.textContent = name; b.title = `Stream ${name}'s client screen`; b.onclick = () => toggleLive(b, name);

    return b;
  }));
  live.hidden = !sets.length;
});

document.addEventListener('visibilitychange', () => {
  for (const figure of lives.querySelectorAll('figure')) {
    const stream = within(figure, 'img', HTMLImageElement);

    if (document.hidden) stream.removeAttribute('src'); else stream.src = liveSrc(figure.dataset.set ?? '');
  }
});

const params = new URLSearchParams(location.search), chosen = params.get('run');

if (chosen) void openRun(chosen, params.has('t') ? Number(params.get('t')) : null); else void showPicker();
