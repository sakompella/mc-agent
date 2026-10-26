import * as ArenaMap from './arena-map.ts';
import { esc } from './code-display.ts';
import { byId, fetchJson, within } from './dom.ts';
import { papercutHTML } from './papercut-list.ts';
import { scale, type Scale } from './scale.ts';
import { shownAt } from './shown.ts';
import { clockText, stepHTML } from './step-view.ts';
import { steps } from './steps.ts';
import { statusText, storyHTML } from './summaries.ts';
import type { Box } from './arena-map.ts';
import type { Kind, Moment, MomentOf, Papercut, Run, RunSummary, Summaries } from './run.ts';

const who = byId('who', HTMLButtonElement), picker = byId('picker', HTMLDivElement), stepsPane = byId('steps', HTMLDivElement);

const img = byId('img', HTMLImageElement), nopic = byId('nopic', HTMLSpanElement), cap = byId('cap', HTMLSpanElement), inset = byId('inset', HTMLDivElement), frame = byId('frame', HTMLDivElement);

const evalrow = byId('evalrow', HTMLDivElement), evalfacts = byId('evalfacts', HTMLDivElement), pathbox = byId('pathbox', HTMLDivElement);

const pathCanvas = byId('path', HTMLCanvasElement), pathkey = byId('pathkey', HTMLDivElement);

const tracks = byId('tracks', HTMLDivElement), agentlane = byId('agentlane', HTMLDivElement), evallane = byId('evallane', HTMLDivElement), outcome = byId('outcome', HTMLSpanElement);

const tabs = byId('tabs', HTMLSpanElement), storyPane = byId('story', HTMLDivElement), looksPane = byId('looks', HTMLDivElement), papercutPane = byId('papercuts', HTMLDivElement), summeta = byId('summeta', HTMLSpanElement);

const play = byId('play', HTMLButtonElement), speed = byId('speed', HTMLSelectElement), lives = byId('lives', HTMLDivElement), live = byId('live', HTMLSpanElement);

const frameUrl = (run: Run, name: string): string => `/api/runs/${encodeURIComponent(run.id)}/frames/${name}`;

const clientFrameUrl = (run: Run, name: string): string => `/api/runs/${encodeURIComponent(run.id)}/client-frames/${name}`;

let run: Run | null = null, etag: string | null = null, t = 0, playing = false, following = false, showClient = false, lastImage: string | null = null, picked: string | null = null;

let timeline: Scale = scale(0, 1, []), stepNodes: HTMLElement[] = [], lookNodes: HTMLElement[] = [], shownStep: HTMLElement | null | undefined;

/** When the run ends on the page: now while it runs, else its end, or its last moment if it has no end or a moment came after. */
function end(r: Run): number {
  const last = r.moments.at(-1)?.at ?? r.startedAt;

  return r.status === 'running' ? Math.max(Date.now(), last) : Math.max(r.endedAt ?? last, last);
}

const firstAfter = <K extends Kind>(r: Run, kind: K, at: number): MomentOf<K> | undefined => r.moments.find((m): m is MomentOf<K> => m.kind === kind && m.at > at);

async function showPicker(): Promise<void> {
  const runs = await fetchJson<RunSummary[]>('/api/runs');

  const rows = runs.map(r => {
    const size = r.frameSize ? `${r.frameSize.width}x${r.frameSize.height}` : '';
    const result = r.done ? `done ${clockText((r.timeToDoneS ?? 0) * 1000)}` : r.end ?? '';

    return `<tr class="run${run && r.id === run.id ? ' on' : ''}" data-id="${esc(r.id)}"><td>${new Date(r.startedAt).toLocaleString()}</td><td class="id">${esc(r.id)}</td>
      <td>${esc(r.task ?? r.objective ?? '')}</td><td>${esc(r.set ?? '')}</td><td>${size}</td><td>${r.status === 'running' ? '<span class="lv">LIVE</span>' : esc(result || r.status)}</td></tr>`;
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
  run = null; etag = null; playing = false; summaries = null; shownSummaries = null; shownPapercuts = null; showClient = false;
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

function buildRun(r: Run): void {
  within(who, '.t', HTMLSpanElement).textContent = r.objective ?? r.id;
  const size = r.frameSize ? `${r.frameSize.width}×${r.frameSize.height}` : '';
  within(who, '.m', HTMLSpanElement).textContent = [r.id, r.model, r.set, size].filter(Boolean).join(' · ') + ' ▾';
  const badge = byId('badge', HTMLSpanElement);
  badge.textContent = r.status === 'running' ? 'LIVE' : 'REPLAY';
  badge.className = r.status === 'running' ? 'live' : 'replay';
  const list = steps(r), unfolded = unfoldedSteps(), scrolled = stepsPane.scrollTop, current = shownStep?.dataset.key;
  stepsPane.innerHTML = list.length ? list.map(s => stepHTML(r, s)).join('') : '<p class="none">No steps yet.</p>';
  stepNodes = [...stepsPane.querySelectorAll<HTMLElement>(':scope > .step')];
  unfold(unfolded);
  stepsPane.scrollTop = scrolled;
  shownStep = current === undefined ? undefined : stepNodes.find(n => n.dataset.key === current);
  applyCallLines();
  const looks = r.moments.filter(m => m.kind === 'look');
  looksPane.innerHTML = looks.length
    ? looks.map(m => `<figure data-at="${m.at}" data-image="${m.image}"><img loading="lazy" alt="" src="${frameUrl(r, m.image)}"><figcaption>${clockText(m.at - r.startedAt)} · ${esc(m.label || m.via)}</figcaption></figure>`).join('')
    : '<p class="none">The agent never looked at the game in this run.</p>';
  lookNodes = [...looksPane.querySelectorAll<HTMLElement>('figure')];
  within(tabs, '[data-tab=looks]', HTMLButtonElement).textContent = looks.length ? `Looks ${looks.length}` : 'Looks';
  buildLanes(r);
  buildEvaluator(r);
}

/** The folds open in each step, by the step's key: -1 for the step itself, else the index of the fold within it. */
function unfoldedSteps(): Map<string, number[]> {
  return new Map(stepNodes.flatMap(n => {
    const open = [n, ...n.querySelectorAll('details')].flatMap((d, i) => d instanceof HTMLDetailsElement && d.open ? [i - 1] : []);

    return open.length && n.dataset.key ? [[n.dataset.key, open] as const] : [];
  }));
}

function unfold(unfolded: ReadonlyMap<string, readonly number[]>): void {
  for (const n of stepNodes) {
    const folds = [n, ...n.querySelectorAll('details')];

    for (const i of unfolded.get(n.dataset.key ?? '') ?? []) {
      const d = folds[i + 1];

      if (d instanceof HTMLDetailsElement) d.open = true;
    }
  }
}

const pct = (at: number): string => `${timeline.pos(at) * 100}%`;

function buildLanes(r: Run): void {
  const ev = r.evaluator, deaths = ev?.track?.deaths ?? [];
  const finish = end(r), until = (m: Moment): number => 'end' in m ? m.end ?? (r.status === 'running' ? finish : m.at) : m.at;
  const activity = [...r.moments.flatMap(m => m.kind === 'client' ? [] : [[m.at, until(m)] as const]), ...[...ev?.milestones.map(ms => ms.at) ?? [], ...deaths].map(at => [at, at] as const)];
  timeline = scale(r.startedAt, finish, activity);
  const ticks: string[] = [];

  for (const m of r.moments) {
    const cls = m.kind === 'turn' ? 'tick' : m.kind === 'event' ? 'tick event' : m.kind === 'look' ? 'tick look' : m.kind === 'bash' || m.kind === 'execution' ? 'tick code' : null;

    if (cls) ticks.push(`<div class="${cls}" style="left:${pct(m.at)}" title="${clockText(m.at - r.startedAt)} ${m.kind}"></div>`);
  }

  agentlane.innerHTML = ticks.join('');
  tracks.querySelectorAll('.fold').forEach(n => n.remove());
  tracks.insertAdjacentHTML('afterbegin', timeline.folds.map(f => `<div class="fold" style="left:${pct(f.start)};width:calc(${pct(f.end)} - ${pct(f.start)})" title="nothing happened for ${clockText(f.end - f.start)}">idle ${clockText(f.end - f.start)}</div>`).join(''));
  const clients = r.moments.filter(m => m.kind === 'client'), first = clients[0], last = clients.at(-1);
  const strip = first && last ? `<div class="clients" style="left:${pct(first.at)};width:calc(${pct(last.at)} - ${pct(first.at)})" title="client frames the evaluator recorded"></div>` : '';
  let previous = -1, low = false;

  const marks = (ev?.milestones ?? []).map(ms => {
    const at = timeline.pos(ms.at);
    low = at - previous < 0.08 ? !low : false; previous = at;

    return `<div class="mark${low ? ' low' : ''}" style="left:${pct(ms.at)}" title="${clockText(ms.at - r.startedAt)} ${esc(ms.name)}">${esc(ms.name.replaceAll('_', ' '))}</div>`;
  });

  const deathMarks = deaths.map(at => `<div class="died" style="left:${pct(at)}" title="died at ${clockText(at - r.startedAt)}">✕</div>`);
  evallane.innerHTML = strip + marks.join('') + deathMarks.join('');
  evallane.hidden = byId('evallbl', HTMLSpanElement).hidden = !ev && !clients.length;
  outcome.className = ev?.done ? 'done' : '';
  outcome.textContent = !ev ? '' : ev.done ? `done in ${clockText((ev.timeToDoneS ?? 0) * 1000)}` : `${ev.end === 'time' ? 'out of time' : ev.end} at ${clockText(ev.runS * 1000)}`;
}

let pathBox: Box | null = null, pathDrawnAt: number | null = null, pathMap: ArenaMap.ArenaMap | null = null;

const JUMP_BLOCKS = 4;  // a longer step between samples is a teleport (a respawn), not walking, so the line breaks there

function buildEvaluator(r: Run): void {
  const ev = r.evaluator, positions = ev?.track, clients = r.moments.some(m => m.kind === 'client');
  evalrow.hidden = !ev && !clients;
  const still = positions ? ArenaMap.stillAt(positions.samples) : null;
  const moved = positions && !still && positions.samples.length > 0;
  pathbox.hidden = !moved;
  pathBox = moved ? ArenaMap.bounds([], positions.samples) : null;
  pathDrawnAt = null;

  if (moved) pathkey.innerHTML = `path · ${positions.samples.length} samples · <span class="start">● start</span> ■ end <span class="death">✕ death</span> <span class="ms">◆ milestone</span> ○ now`;
  const facts = ev ? [ev.task, ev.set, ev.deaths == null ? null : `deaths ${ev.deaths}`, ev.leftRegionS == null ? null : `left the region at ${clockText(ev.leftRegionS * 1000)}`, ev.pausedS ? `paused ${ev.pausedS} s` : null] : [];
  const stayed = still ? `Did not move: stayed at x ${Math.floor(still.x)}, z ${Math.floor(still.z)}.` : null;
  const toggle = clients ? `<button id="clienttoggle" title="Show the client's own screen, which the evaluator recorded and the agent never saw">client screen</button>` : '';
  evalfacts.innerHTML = `<span class="tag" title="Evaluator data: the agent never saw it">EVAL ONLY</span>${toggle}${[...facts, stayed].flatMap(f => f ? [`<span>${esc(String(f))}</span>`] : []).join('')}`;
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

  mark(0, (x, z) => { ctx.fillStyle = '#8fcf8a'; ctx.beginPath(); ctx.arc(x, z, 4, 0, 7); ctx.fill(); });
  mark(samples.length - 1, (x, z) => { ctx.strokeStyle = '#f0f0f2'; ctx.lineWidth = 2; ctx.strokeRect(x - 4, z - 4, 8, 8); });

  for (const ms of ev.milestones) mark(sampleAt(samples, ms.at), (x, z) => {
    ctx.fillStyle = ms.at <= at ? '#c792ea' : '#5b4a6e'; ctx.beginPath(); ctx.moveTo(x, z - 5); ctx.lineTo(x + 4, z); ctx.lineTo(x, z + 5); ctx.lineTo(x - 4, z); ctx.fill();
  });

  for (const death of positions.deaths) mark(sampleAt(samples, death), (x, z) => {
    ctx.strokeStyle = '#e0564f'; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.moveTo(x - 4, z - 4); ctx.lineTo(x + 4, z + 4); ctx.moveTo(x + 4, z - 4); ctx.lineTo(x - 4, z + 4); ctx.stroke();
  });
  mark(now, (x, z) => { ctx.fillStyle = '#f0f0f2'; ctx.strokeStyle = '#0b0b0d'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(x, z, 5, 0, 7); ctx.fill(); ctx.stroke(); });
}

function showImage(src: string): void {
  if (lastImage !== src) { img.src = src; lastImage = src; }
}

function renderFrame(r: Run, at: number): void {
  frame.classList.toggle('client', showClient);
  evalfacts.querySelector('#clienttoggle')?.classList.toggle('on', showClient);

  if (showClient) {
    const m = shownAt(r, ['client'], at), next = firstAfter(r, 'client', at);
    img.hidden = cap.hidden = !m; nopic.hidden = !!m; inset.hidden = true;
    nopic.textContent = next ? `No client frame yet. The first is at ${clockText(next.at - r.startedAt)}.` : 'No client frames in this run.';

    if (!m) return;
    showImage(clientFrameUrl(r, m.image));
    cap.className = 'client'; cap.textContent = `EVAL ONLY · the client's own screen · ${clockText(m.at - r.startedAt)}`;

    return;
  }

  const m = shownAt(r, ['look', 'frame'], at, picked);
  img.hidden = cap.hidden = !m; nopic.hidden = !!m;

  if (!m) {
    inset.hidden = true;
    const next = firstAfter(r, 'look', at);
    nopic.textContent = next ? `No look yet: the agent has not seen the game at ${clockText(at - r.startedAt)}. First look at ${clockText(next.at - r.startedAt)}.` : 'The agent never looked at the game in this run.';

    return;
  }

  showImage(frameUrl(r, m.image));
  const look = m.kind === 'look' ? m : shownAt(r, ['look'], at, picked);
  cap.className = m.kind === 'look' ? 'look' : '';
  cap.textContent = m.kind === 'look' ? `SEEN BY THE AGENT · ${clockText(m.at - r.startedAt)} · ${m.via} ${m.label}` : `observed, not shown to the model · ${clockText(m.at - r.startedAt)}`;
  inset.hidden = m.kind === 'look' || !look;

  if (look && m.kind !== 'look') {
    const insetImg = within(inset, 'img', HTMLImageElement), src = frameUrl(r, look.image);

    if (!insetImg.src.endsWith(src)) insetImg.src = src;
  }
}

/** Steps after the playhead are dimmed and the one it is at is marked and kept in view. */
function renderSteps(at: number): void {
  const now = stepNodes.findLast(n => Number(n.dataset.at) <= at) ?? null;

  if (now === shownStep) return;
  shownStep = now;

  for (const n of stepNodes) { n.classList.toggle('future', Number(n.dataset.at) > at); n.classList.toggle('now', n === now); }

  now?.scrollIntoView({ block: 'nearest' });
}

function renderLooks(r: Run, at: number): void {
  const look = shownAt(r, ['look'], at, picked);

  for (const n of lookNodes) { n.classList.toggle('future', Number(n.dataset.at) > at); n.classList.toggle('on', look != null && Number(n.dataset.at) === look.at && n.dataset.image === look.image); }
}

const thousands = (n: number): string => n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;

/** Turns, model calls from code, tokens and spend up to the playhead. Cache reads and writes are counted apart; a spend of 0 is a route priced at 0, so it is not shown. */
function renderStats(r: Run, at: number): void {
  let turns = 0, calls = 0, input = 0, output = 0, cached = 0, cost = 0;

  for (const m of r.moments) {
    if (m.at > at) break;

    if (m.kind !== 'turn' && m.kind !== 'llm') continue;

    if (m.kind === 'turn') turns++; else calls++;
    input += m.tokens.input ?? 0; output += m.tokens.output ?? 0; cached += (m.tokens.cacheRead ?? 0) + (m.tokens.cacheWrite ?? 0); cost += m.cost || 0;
  }

  const spend = cost > 0 ? `<span>spend <b>$${cost.toFixed(2)}</b></span>` : '';
  byId('stats', HTMLDivElement).innerHTML = `<span>turns <b>${turns}</b></span><span title="model calls the agent's programs made, apart from its own turns">AI calls from code <b>${calls}</b></span><span>tokens <b>${thousands(input)}</b> in <b>${thousands(output)}</b> out <b>${thousands(cached)}</b> cached</span>${spend}`;
}

function render(): void {
  if (!run) return;
  const last = end(run);
  t = Math.min(Math.max(t, run.startedAt), last);
  const place = pct(t);
  byId('head', HTMLDivElement).style.left = place; byId('fill', HTMLDivElement).style.width = place;
  byId('clock', HTMLSpanElement).innerHTML = `${clockText(t - run.startedAt)} <small>/ ${clockText(last - run.startedAt)}</small>`;
  play.textContent = playing ? '❚❚' : '▶';
  renderFrame(run, t); renderSteps(t); renderLooks(run, t); renderStories(t); renderStats(run, t); renderPath(run, t);
}

type Tab = 'steps' | 'story' | 'looks' | 'papercuts';

const TABS: readonly Tab[] = ['steps', 'story', 'looks', 'papercuts'];

let summaries: Summaries | null = null, shownSummaries: string | null = null, tab: Tab = 'steps';

/** Puts each call's summary line under its call. */
function applyCallLines(): void {
  for (const line of summaries?.calls ?? []) {
    const n = stepsPane.querySelector(`[data-gist="${CSS.escape(line.call)}"]`);

    if (n) { n.textContent = line.text; n.setAttribute('data-by', summaries?.model ?? ''); }
  }
}

async function loadSummaries(id: string): Promise<void> {
  const fresh = await fetchJson<Summaries>(`/api/runs/${encodeURIComponent(id)}/summaries`);
  const text = JSON.stringify(fresh);

  if (!run || run.id !== id || text === shownSummaries) return;
  summaries = fresh; shownSummaries = text;
  const shown = run;
  storyPane.innerHTML = fresh.stories.length ? fresh.stories.map(s => storyHTML(shown, s)).join('') : `<p class="none">${fresh.state === 'off' ? 'Summaries are off.' : 'No story yet: a paragraph comes at a natural break in the run, at most one a minute.'}</p>`;
  summeta.textContent = statusText(fresh);
  applyCallLines();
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
  stepsPane.hidden = next !== 'steps'; storyPane.hidden = next !== 'story'; looksPane.hidden = next !== 'looks'; papercutPane.hidden = next !== 'papercuts';
  summeta.hidden = next !== 'steps' && next !== 'story';

  if (run) render();
}

tabs.onclick = e => {
  const chosen = TABS.find(name => e.target instanceof HTMLButtonElement && e.target.dataset.tab === name);

  if (chosen) showTab(chosen);
};

/** Paragraphs after the playhead are dimmed, the one it is inside is marked and kept in view. */
function renderStories(at: number): void {
  if (tab !== 'story') return;
  let now: HTMLElement | null = null;

  for (const n of storyPane.querySelectorAll<HTMLElement>('.sum')) {
    const start = Number(n.dataset.start), end = Number(n.dataset.end);
    n.classList.toggle('future', start >= at);
    const inside = start < at && at <= end;

    if (inside && !n.classList.contains('now')) now = n;
    n.classList.toggle('now', inside);
  }

  now?.scrollIntoView({ block: 'nearest' });
}

for (const pane of [stepsPane, storyPane, looksPane, papercutPane]) pane.onclick = e => {
  const n = e.target instanceof Element ? e.target.closest('.tm, .chip, figure') : null;

  if (!(n instanceof HTMLElement) || !n.dataset.at) return;
  e.preventDefault();
  seekTo(Number(n.dataset.at), n.dataset.image ?? null);
};

evalfacts.onclick = e => {
  if (!(e.target instanceof HTMLButtonElement) || e.target.id !== 'clienttoggle') return;
  showClient = !showClient; lastImage = null; render();
};

/** Moves the playhead; picking a look also shows that image, the agent's, rather than the client's screen. */
function seekTo(at: number, look: string | null = null): void {
  if (!run) return;
  t = at; picked = look; following = run.status === 'running' && at >= end(run) - 1000;

  if (look !== null) showClient = false;
  render();
}

const seekAtPointer = (e: PointerEvent): void => {
  if (!run) return;
  const box = tracks.getBoundingClientRect();
  seekTo(timeline.at((e.clientX - box.left) / box.width));
};

tracks.onpointerdown = e => {
  if (!run) return;
  tracks.setPointerCapture(e.pointerId); seekAtPointer(e); tracks.onpointermove = seekAtPointer;
};

tracks.onpointerup = () => { tracks.onpointermove = null; };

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
    t += dt * Number(speed.value); picked = null;
    t = timeline.folds.find(f => t > f.start && t < f.end)?.end ?? t;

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
  else if (shown.status === 'running') buildLanes(shown);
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
