import * as ArenaMap from './arena-map.ts';
import * as BlueMap from './bluemap.ts';
import { esc } from './code-display.ts';
import { byId, fetchJson } from './dom.ts';
import { colour, only, outcome, sum, toggled } from './heat.ts';
import type { Cell, Choice, Heatmap, HeatRun, Region } from './run.ts';

const form = byId('filters', HTMLFormElement), canvas = byId('map', HTMLCanvasElement), tip = byId('tip', HTMLDivElement), list = byId('runs', HTMLDivElement);

const CHOICES: readonly Choice[] = ['task', 'scene', 'agent', 'frame'];

const FILTERS = [...CHOICES, 'since', 'until'] as const;

type Metric = 'dwellS' | 'visits';

/** BlueMap's render of a set's world over a map's box, one canvas pixel a block, once its tiles are in. */
interface Terrain {
  set: string;
  box: ArenaMap.Box;
  image: HTMLCanvasElement | 'loading' | 'missing';
}

let heat: Heatmap | null = null, map: ArenaMap.ArenaMap | null = null, terrain: Terrain | null = null;

let hidden = new Set<string>(), pinned = new Set<string>(), hovered: string | null = null;

function field(name: string): HTMLSelectElement | HTMLInputElement {
  const node = form.elements.namedItem(name);

  if (!(node instanceof HTMLSelectElement || node instanceof HTMLInputElement)) throw new Error(`the filters have no field ${name}`);

  return node;
}

const checked = (name: string): boolean => {
  const box = field(name);

  return box instanceof HTMLInputElement && box.checked;
};

const metric = (): Metric => field('metric').value === 'visits' ? 'visits' : 'dwellS';

// Magma's stops. A log scale, so the few cells where runs start or wait do not wash out the rest; any time at all is visibly above nothing.
const RAMP: readonly (readonly [number, number, number])[] = [[59, 15, 112], [140, 41, 129], [222, 73, 104], [254, 159, 109], [252, 253, 191]];

const color = (f: number): string => {
  const at = f * (RAMP.length - 1), i = Math.min(RAMP.length - 2, Math.floor(at)), w = at - i;
  const [low, high] = [RAMP[i], RAMP[i + 1]];

  if (!low || !high) throw new Error(`no colour stop at ${i}`);

  return `rgb(${low.map((c, k) => Math.round(c + ((high[k] ?? c) - c) * w)).join()})`;
};

const level = (value: number, max: number): number => 0.12 + 0.88 * Math.log1p(value) / Math.log1p(max);

function filters(): URLSearchParams {
  const params = new URLSearchParams();

  for (const name of FILTERS) if (field(name).value) params.set(name, field(name).value);

  return params;
}

/** The whole view, so a link or a reload opens it again: the filters, then what is drawn and which runs. Run ids have no commas. */
function remember(): void {
  const params = filters();
  params.set('metric', field('metric').value);

  if (checked('paths')) params.set('paths', 'on');

  if (!checked('map')) params.set('map', 'off');

  if (field('mapset').value) params.set('mapset', field('mapset').value);
  params.set('opacity', field('opacity').value);

  if (hidden.size) params.set('hide', [...hidden].join(','));

  if (pinned.size) params.set('pin', [...pinned].join(','));
  history.replaceState(null, '', `?${params}`);
}

const shown = (h: Heatmap): HeatRun[] => h.runs.filter(r => !hidden.has(r.id));

const newestFirst = (h: Heatmap): HeatRun[] => [...h.runs].reverse();

const colourOf = (h: Heatmap, id: string): string => colour(newestFirst(h).findIndex(r => r.id === id));

async function load(): Promise<void> {
  const fresh = heat = await fetchJson<Heatmap>(`/api/heatmap?${filters()}`);

  for (const name of CHOICES) {
    const select = field(name), chosen = select.value;
    select.innerHTML = `<option value="">all</option>` + fresh.options[name].map(v => `<option${v === chosen ? ' selected' : ''}>${esc(v)}</option>`).join('');
  }

  const sets = [...new Set(fresh.runs.map(r => r.set))], mapSet = field('mapset'), most = [...sets].sort((a, b) => fresh.runs.filter(r => r.set === b).length - fresh.runs.filter(r => r.set === a).length)[0];
  const keep = sets.includes(mapSet.value) ? mapSet.value : most;
  mapSet.innerHTML = sets.map(s => `<option${s === keep ? ' selected' : ''}>${esc(s)}</option>`).join('');
  listRuns(fresh);
  draw(fresh);
  remember();
}

function listRuns(h: Heatmap): void {
  const on = shown(h).length;
  byId('count', HTMLHeadingElement).innerHTML = `${h.runs.length} RUNS${on < h.runs.length ? ` · ${on} SHOWN <button type="button" data-act="all">show all</button>` : ''}`;

  list.innerHTML = newestFirst(h).map((r, i) => {
    const when = `${r.id.slice(4, 6)}-${r.id.slice(6, 8)} ${r.id.slice(9, 11)}:${r.id.slice(11, 13)}`, off = hidden.has(r.id);
    const replay = r.replay ? `<a href="/?run=${encodeURIComponent(r.id)}" title="open this run's replay">replay</a>` : '';

    return `<div class="run${off ? ' off' : ''}${pinned.has(r.id) ? ' pin' : ''}" data-id="${esc(r.id)}" title="${esc(r.id)}">
      <span class="sw" style="background:${colour(i)}"></span>
      <div class="what"><div class="task">${esc(r.task ?? '')} <span>${esc(r.scene)}</span></div><div class="who">${esc(r.agent)}${r.label ? ` · ${esc(r.label)}` : ''} · ${esc(r.set)} · ${when}</div></div>
      <span class="out${r.done ? ' done' : ''}">${esc(outcome(r))}</span>
      <span class="acts"><button type="button" data-act="only" title="show only this run, or all again">only</button><button type="button" data-act="hide">${off ? 'show' : 'hide'}</button>${replay}</span>
    </div>`;
  }).join('');
}

async function tileImage(url: string): Promise<Uint8ClampedArray | undefined> {
  const image = new Image();
  image.src = url;

  try {
    await image.decode();
  } catch {
    return undefined;
  }

  const scratch = document.createElement('canvas');
  scratch.width = image.naturalWidth; scratch.height = image.naturalHeight;
  const ctx = scratch.getContext('2d', { willReadFrequently: true });

  if (!ctx) throw new Error('the tile canvas has no 2d context');
  ctx.drawImage(image, 0, 0);

  return ctx.getImageData(0, 0, scratch.width, scratch.height).data;
}

async function loadTerrain(loading: Terrain): Promise<void> {
  const { set, box } = loading, base = `/api/sets/${encodeURIComponent(set)}/map`, response = await fetch(`${base}/settings.json`);

  if (!response.ok) {
    loading.image = 'missing';
  } else {
    const settings: { lowres: { tileSize: [number, number] } } = await response.json(), size = settings.lowres.tileSize[0];
    const images = new Map(await Promise.all(BlueMap.tiles(box, size).map(async t => [`${t.tx},${t.tz}`, await tileImage(`${base}/tiles/1/x${t.tx}/z${t.tz}.png`)] as const)));
    const image = document.createElement('canvas');
    image.width = box.x1 - box.x0; image.height = box.z1 - box.z0;
    image.getContext('2d')?.putImageData(new ImageData(BlueMap.compose(box, size, t => images.get(`${t.tx},${t.tz}`)), image.width, image.height), 0, 0);
    loading.image = image;
  }

  if (terrain === loading && heat) draw(heat);
}

const sameBox = (a: ArenaMap.Box, b: ArenaMap.Box): boolean => a.x0 === b.x0 && a.z0 === b.z0 && a.x1 === b.x1 && a.z1 === b.z1;

function ground(box: ArenaMap.Box): Terrain | null {
  const set = field('mapset').value;

  if (!checked('map') || !set) return null;

  if (!terrain || terrain.set !== set || !sameBox(terrain.box, box)) {
    terrain = { set, box, image: 'loading' };
    void loadTerrain(terrain);
  }

  return terrain;
}

function groundNote(under: Terrain | null): string {
  if (!under) return '';

  if (under.image === 'loading') return ` Loading the map of ${esc(under.set)}.`;

  if (under.image === 'missing') return ` No BlueMap render of set ${esc(under.set)} on this host.`;

  return ` Under it, BlueMap's top-down render of set ${esc(under.set)}: its world as it is now, not as it was in these runs (the evaluator rebuilds the arena for each run).`;
}

function drawPath(drawn: ArenaMap.ArenaMap, run: HeatRun, stroke: string, strong: boolean): void {
  const { ctx } = drawn, points = run.path.map(([x, z]) => [drawn.x(x), drawn.z(z)] as const), first = points[0], last = points.at(-1);

  if (!first || !last) return;
  ctx.save();
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';

  for (const [width, style] of [[strong ? 5 : 3, 'rgba(0,0,0,.7)'], [strong ? 2.5 : 1.2, stroke]] as const) {
    ctx.lineWidth = width; ctx.strokeStyle = style; ctx.beginPath();

    for (const [x, y] of points) ctx.lineTo(x, y);
    ctx.stroke();
  }

  ctx.fillStyle = stroke; ctx.strokeStyle = '#000'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.arc(first[0], first[1], strong ? 5 : 3.5, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
  const end = strong ? 9 : 6;
  ctx.fillRect(last[0] - end / 2, last[1] - end / 2, end, end); ctx.strokeRect(last[0] - end / 2, last[1] - end / 2, end, end);
  ctx.restore();
}

function draw(h: Heatmap): void {
  const which = metric(), on = shown(h), cells = sum(on);
  const regions: Region[] = [...new Map(h.runs.flatMap(r => r.region ? [[r.region.join(), r.region] as const] : [])).values()];
  const everywhere = h.runs.flatMap(r => r.cells.map(c => ({ x: c.x + 0.5, z: c.z + 0.5 })));
  const drawn = map = ArenaMap.frame(canvas, ArenaMap.bounds(regions, everywhere));
  const under = ground(drawn.box), max = Math.max(1e-9, ...cells.map(c => c[which])), { ctx, box } = drawn;

  if (under?.image instanceof HTMLCanvasElement) {
    ctx.imageSmoothingEnabled = false; ctx.globalAlpha = Number(field('opacity').value) / 100;
    ctx.drawImage(under.image, drawn.x(box.x0), drawn.z(box.z0), (box.x1 - box.x0) * drawn.cell, (box.z1 - box.z0) * drawn.cell);
    ctx.globalAlpha = 0.8;
  }

  for (const c of cells) { ctx.fillStyle = color(level(c[which], max)); ctx.fillRect(drawn.x(c.x), drawn.z(c.z), Math.ceil(drawn.cell), Math.ceil(drawn.cell)); }

  ctx.globalAlpha = 1;

  for (const region of regions) ArenaMap.region(drawn, region);

  const marked = (r: HeatRun): boolean => pinned.has(r.id) || hovered === r.id;

  for (const r of on) if (checked('paths') && !marked(r)) drawPath(drawn, r, colourOf(h, r.id), false);

  for (const r of h.runs) if (marked(r)) drawPath(drawn, r, colourOf(h, r.id), true);
  const runs = on.length, every = [...new Set(on.map(r => r.sampleS))].join(' or ');

  const meaning = which === 'dwellS'
    ? `<b>Dwell</b>: seconds the player's feet were in each block column (x, z; height ignored), summed over the ${runs} runs shown. Counted from position samples every ${every} s of server time, each worth that long.`
    : `<b>Visits</b>: times a run came into each block column (x, z; height ignored) from another one, summed over the ${runs} runs shown, from position samples every ${every} s.`;

  byId('meaning', HTMLDivElement).innerHTML = `${meaning} Dashed: the arena region the evaluator restores. Log colour scale. A run's path is its colour, from the dot to the square.${groundNote(under)}
    <div id="scale">0 <canvas id="bar" width="220" height="10"></canvas> ${which === 'dwellS' ? `${max.toFixed(1)} s` : max}</div>`;
  const bar = byId('bar', HTMLCanvasElement).getContext('2d');

  if (!bar) throw new Error('the scale bar has no 2d context');

  for (let i = 0; i < 220; i++) { bar.fillStyle = color(0.12 + 0.88 * i / 219); bar.fillRect(i, 0, 1, 10); }
}

const tipText = (h: Heatmap, x: number, z: number, cell: Cell | undefined): string => cell
  ? `x ${x} z ${z} · dwell ${cell.dwellS.toFixed(2)} s (${(cell.dwellS / Math.max(1, shown(h).length)).toFixed(2)} s a run) · visits ${cell.visits}`
  : `x ${x} z ${z} · never`;

canvas.onmousemove = e => {
  if (!map || !heat) return;
  const box = canvas.getBoundingClientRect(), px = e.clientX - box.left, py = e.clientY - box.top;
  const block = map.toBlock(px, py), x = Math.floor(block.x), z = Math.floor(block.z);
  tip.hidden = false; tip.style.left = `${px + 14}px`; tip.style.top = `${py + 10}px`;
  tip.textContent = tipText(heat, x, z, sum(shown(heat)).find(c => c.x === x && c.z === z));
};

canvas.onmouseleave = () => { tip.hidden = true; };

const rowOf = (e: Event): HTMLElement | null => {
  const row = e.target instanceof Element ? e.target.closest('.run') : null;

  return row instanceof HTMLElement ? row : null;
};

list.onmouseover = e => {
  const id = rowOf(e)?.dataset.id ?? null;

  if (id !== hovered && heat) { hovered = id; draw(heat); }
};

list.onmouseleave = () => { if (hovered && heat) { hovered = null; draw(heat); } };

byId('runlist', HTMLElement).onclick = e => {
  if (!heat || (e.target instanceof Element && e.target.closest('a'))) return;
  const act = e.target instanceof HTMLElement ? e.target.dataset.act : undefined, id = rowOf(e)?.dataset.id;

  if (act === 'all') hidden = new Set();
  else if (!id) return;
  else if (act === 'only') hidden = only(heat.runs.map(r => r.id), hidden, id);
  else if (act === 'hide') hidden = toggled(hidden, id);
  else pinned = toggled(pinned, id);
  listRuns(heat); draw(heat); remember();
};

const REDRAW = new Set(['metric', 'map', 'mapset', 'paths']);

form.onchange = e => {
  const name = e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement ? e.target.name : '';

  if (REDRAW.has(name) || name === 'opacity') {
    remember();

    if (heat) draw(heat);
  } else void load();
};

field('opacity').oninput = () => { if (heat) draw(heat); };

addEventListener('resize', () => { if (heat) draw(heat); });

const params = new URLSearchParams(location.search);

for (const name of FILTERS) {
  const value = params.get(name);

  if (value == null) continue;
  const input = field(name);

  if (input instanceof HTMLSelectElement) input.innerHTML = `<option>${esc(value)}</option>`;
  input.value = value;
}

for (const name of ['metric', 'opacity'] as const) {
  const value = params.get(name);

  if (value != null) field(name).value = value;
}

const mapSet = params.get('mapset');

if (mapSet != null) field('mapset').innerHTML = `<option selected>${esc(mapSet)}</option>`;

for (const [name, on] of [['paths', params.get('paths') === 'on'], ['map', params.get('map') !== 'off']] as const) {
  const box = field(name);

  if (box instanceof HTMLInputElement) box.checked = on;
}

const ids = (name: string): Set<string> => new Set(params.get(name)?.split(',').filter(Boolean));

hidden = ids('hide');

pinned = ids('pin');

void load();
