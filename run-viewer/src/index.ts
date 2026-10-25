import * as ArenaMap from './arena-map.ts';
import { codeHTML, esc } from './code-display.ts';
import { byId, fetchJson, within } from './dom.ts';
import type { Box } from './arena-map.ts';
import type { Bash, Eval, Execution, Job, Json, Kind, Moment, MomentOf, Run, RunSummary } from './run.ts';

const who = byId('who', HTMLButtonElement), picker = byId('picker', HTMLDivElement), words = byId('words', HTMLDivElement);

const code = byId('code', HTMLDivElement), out = byId('out', HTMLPreElement), codemeta = byId('codemeta', HTMLSpanElement);

const img = byId('img', HTMLImageElement), nopic = byId('nopic', HTMLSpanElement), cap = byId('cap', HTMLSpanElement), inset = byId('inset', HTMLDivElement);

const client = byId('client', HTMLDivElement), views = byId('views', HTMLDivElement), track = byId('track', HTMLDivElement);

const pathCanvas = byId('path', HTMLCanvasElement), pathpane = byId('pathpane', HTMLElement), pathkey = byId('pathkey', HTMLDivElement);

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
  run = null; etag = null; playing = false;
  const opened = await load(id);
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

/** What the code pane shows: a program an execution ran, a bash command, and in older runs a REPL evaluation or a job. */
const CODE = ['eval', 'job', 'bash', 'execution'] as const;

type Code = MomentOf<typeof CODE[number]>;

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
interface Shown {
  text: string;
  previous: string | null | undefined;
}

function codeOf(m: Code, earlier: readonly Code[]): Shown {
  switch (m.kind) {
    case 'eval': return { text: m.code, previous: earlier.find((x): x is Eval => x.kind === 'eval')?.code };
    case 'job': return { text: m.source ?? '(the job\'s source was not recorded)', previous: earlier.find((x): x is Job => x.kind === 'job')?.source };
    case 'bash': return { text: m.command, previous: earlier.find((x): x is Bash => x.kind === 'bash')?.command };
    case 'execution': return { text: m.source ?? (m.end == null ? '(the source is recorded when the execution ends)' : '(the source was not recorded)'), previous: earlier.find((x): x is Execution => x.kind === 'execution' && x.program === m.program)?.source };
  }
}

function codeTitle(m: Code): string {
  switch (m.kind) {
    case 'eval': return `repl_eval${m.takeControl ? ' · takeControl' : ''}`;
    case 'job': return `job ${esc(m.program ?? m.job)}`;
    case 'bash': return `bash ${m.id}${m.mode === 'async' ? ' · async' : ''}`;
    case 'execution': return `execution ${esc(m.execution)} · ${esc(m.program ?? '?')}${m.bash == null ? '' : ` · bash ${m.bash}`}`;
  }
}

function codeStatus(m: Code, running: boolean): string {
  if (running) return 'running';

  switch (m.kind) {
    case 'eval': return m.ok ? 'ok' : 'error';
    case 'job': return m.state ?? '?';
    case 'bash': return m.status ?? 'running';
    case 'execution': return 'ended';
  }
}

function renderCode(r: Run, at: number): void {
  const m = lastBefore(r, CODE, at);

  if (!m) {
    code.innerHTML = ''; out.textContent = ''; codemeta.textContent = '';

    return;
  }

  const codes = r.moments.filter((x): x is Code => isOneOf(x, CODE));
  const i = codes.indexOf(m);
  const running = m.end == null || m.end > at;

  if (code.dataset.at !== String(m.at)) {
    const { text, previous } = codeOf(m, codes.slice(0, i).reverse());
    code.innerHTML = codeHTML(text, previous ?? undefined);
    code.dataset.at = String(m.at);
  }

  const status = codeStatus(m, running);
  const took = m.end != null ? ` · ${((m.end - m.at) / 1000).toFixed(1)} s` : '';
  const good = ['ok', 'running', 'done', 'ended', 'exit 0', 'finished'].includes(status);
  codemeta.innerHTML = `${codeTitle(m)} ${i + 1}/${codes.length} · <span class="${good ? 'ok' : 'bad'}">${esc(status)}</span>${took}`;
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
  renderCode(run, t); renderView(run, t); renderClient(run, t); renderWords(t); renderStats(run, t); renderEvaluator(run, t); renderPath(run, t);
}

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
