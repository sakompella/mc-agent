import * as ArenaMap from './arena-map.ts';
import { byId, fetchJson } from './dom.ts';
import type { Cell, Choice, Heatmap, Region } from './run.ts';

const form = byId('filters', HTMLFormElement), canvas = byId('map', HTMLCanvasElement), tip = byId('tip', HTMLDivElement);

const CHOICES: readonly Choice[] = ['task', 'scene', 'agent', 'frame'];

const FILTERS = [...CHOICES, 'since', 'until'] as const;

type Metric = 'dwellS' | 'visits';

let heat: Heatmap | null = null, map: ArenaMap.ArenaMap | null = null;

function field(name: string): HTMLSelectElement | HTMLInputElement {
  const node = form.elements.namedItem(name);

  if (!(node instanceof HTMLSelectElement || node instanceof HTMLInputElement)) throw new Error(`the filters have no field ${name}`);

  return node;
}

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

function query(): URLSearchParams {
  const params = new URLSearchParams();

  for (const name of [...FILTERS, 'metric']) if (field(name).value) params.set(name, field(name).value);

  return params;
}

async function load(): Promise<void> {
  const params = query();
  history.replaceState(null, '', `?${params}`);
  params.delete('metric');
  const fresh = heat = await fetchJson<Heatmap>(`/api/heatmap?${params}`);

  for (const name of CHOICES) {
    const select = field(name), chosen = select.value;
    select.innerHTML = `<option value="">all</option>` + fresh.options[name].map(v => `<option${v === chosen ? ' selected' : ''}>${v}</option>`).join('');
  }

  byId('count', HTMLHeadingElement).textContent = `${fresh.runs.length} RUNS`;
  byId('runs', HTMLDivElement).innerHTML = fresh.runs.map(r => `<a href="/?run=${encodeURIComponent(r.id)}" title="${r.id}">${r.id}</a>`).join('');
  draw(fresh);
}

function draw(h: Heatmap): void {
  const shown = metric(), cells = h.cells;
  const regions: Region[] = [...new Map(h.runs.flatMap(r => r.region ? [[r.region.join(), r.region] as const] : [])).values()];
  const drawn = map = ArenaMap.frame(canvas, ArenaMap.bounds(regions, cells.map(c => ({ x: c.x + 0.5, z: c.z + 0.5 }))));
  const max = Math.max(1e-9, ...cells.map(c => c[shown]));

  for (const c of cells) { drawn.ctx.fillStyle = color(level(c[shown], max)); drawn.ctx.fillRect(drawn.x(c.x), drawn.z(c.z), Math.ceil(drawn.cell), Math.ceil(drawn.cell)); }

  for (const region of regions) ArenaMap.region(drawn, region);
  const runs = h.runs.length, every = h.sampleS.join(' or ');

  const meaning = shown === 'dwellS'
    ? `<b>Dwell</b>: seconds the player's feet were in each block column (x, z; height ignored), summed over the ${runs} runs. Counted from position samples every ${every} s of server time, each worth that long.`
    : `<b>Visits</b>: times a run came into each block column (x, z; height ignored) from another one, summed over the ${runs} runs, from position samples every ${every} s.`;

  byId('meaning', HTMLDivElement).innerHTML = `${meaning} Dashed: the arena region the evaluator restores. Log colour scale.
    <div id="scale">0 <canvas id="bar" width="220" height="10"></canvas> ${shown === 'dwellS' ? `${max.toFixed(1)} s` : max}</div>`;
  const bar = byId('bar', HTMLCanvasElement).getContext('2d');

  if (!bar) throw new Error('the scale bar has no 2d context');

  for (let i = 0; i < 220; i++) { bar.fillStyle = color(0.12 + 0.88 * i / 219); bar.fillRect(i, 0, 1, 10); }
}

const tipText = (h: Heatmap, x: number, z: number, cell: Cell | undefined): string => cell
  ? `x ${x} z ${z} · dwell ${cell.dwellS.toFixed(2)} s (${(cell.dwellS / h.runs.length).toFixed(2)} s a run) · visits ${cell.visits}`
  : `x ${x} z ${z} · never`;

canvas.onmousemove = e => {
  if (!map || !heat) return;
  const box = canvas.getBoundingClientRect(), px = e.clientX - box.left, py = e.clientY - box.top;
  const block = map.toBlock(px, py), x = Math.floor(block.x), z = Math.floor(block.z);
  tip.hidden = false; tip.style.left = `${px + 14}px`; tip.style.top = `${py + 10}px`;
  tip.textContent = tipText(heat, x, z, heat.cells.find(c => c.x === x && c.z === z));
};

canvas.onmouseleave = () => { tip.hidden = true; };

form.onchange = e => {
  if (e.target instanceof HTMLSelectElement && e.target.name === 'metric') {
    history.replaceState(null, '', `?${query()}`);

    if (heat) draw(heat);
  } else void load();
};

addEventListener('resize', () => { if (heat) draw(heat); });

const params = new URLSearchParams(location.search);

for (const name of FILTERS) {
  const value = params.get(name);

  if (value == null) continue;
  const input = field(name);

  if (input instanceof HTMLSelectElement) input.innerHTML = `<option>${value}</option>`;
  input.value = value;
}

const chosenMetric = params.get('metric');

if (chosenMetric != null) field('metric').value = chosenMetric;

void load();
