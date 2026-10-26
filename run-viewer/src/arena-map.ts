// A plain top-down grid of block coordinates for the run viewer's evaluator maps: x grows east (right), z grows south (down).
import type { Region } from './run.ts';

const LABEL_EVERY = 8, MIN_SPAN = 16, LABEL_PX = 28;

export interface Point {
  x: number;
  z: number;
}

/** The blocks a map shows, x0 to x1 and z0 to z1, corners exclusive at the high end. */
export interface Box {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
}

export interface ArenaMap {
  ctx: CanvasRenderingContext2D;
  cell: number;
  box: Box;
  x: (bx: number) => number;
  z: (bz: number) => number;
  toBlock: (px: number, py: number) => Point;
}

const STILL_BLOCKS = 1;

/** Where the feet stayed when no sample is a block or more from the first; null when they moved or there are none. */
export function stillAt(points: readonly Point[]): Point | null {
  const first = points[0];

  return first && points.every(p => Math.abs(p.x - first.x) < STILL_BLOCKS && Math.abs(p.z - first.z) < STILL_BLOCKS) ? first : null;
}

export function bounds(regions: readonly Region[], points: readonly Point[]): Box {
  const corners = [...regions.map(r => [r[0], r[2], r[3] + 1, r[5] + 1] as const), ...points.map(p => [Math.floor(p.x), Math.floor(p.z), Math.floor(p.x) + 1, Math.floor(p.z) + 1] as const)];

  if (!corners.length) return { x0: 0, z0: 0, x1: MIN_SPAN, z1: MIN_SPAN };

  const reach = corners.reduce((b, [x0, z0, x1, z1]) => ({ x0: Math.min(b.x0, x0), z0: Math.min(b.z0, z0), x1: Math.max(b.x1, x1), z1: Math.max(b.z1, z1) }), { x0: Infinity, z0: Infinity, x1: -Infinity, z1: -Infinity });

  const span = (lo: number, hi: number): [number, number] => {
    const grow = Math.max(2, Math.ceil((MIN_SPAN - (hi - lo)) / 2));

    return [lo - grow, hi + grow];
  };

  const [x0, x1] = span(reach.x0, reach.x1), [z0, z1] = span(reach.z0, reach.z1);

  return { x0, z0, x1, z1 };
}

export function frame(canvas: HTMLCanvasElement, box: Box): ArenaMap {
  const ratio = devicePixelRatio || 1, width = canvas.clientWidth, height = canvas.clientHeight;
  canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');

  if (!ctx) throw new Error('the canvas has no 2d context');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const margin = 26;
  const cell = Math.min((width - margin - 14) / (box.x1 - box.x0), (height - margin - 6) / (box.z1 - box.z0));
  const left = margin + (width - margin - 14 - cell * (box.x1 - box.x0)) / 2, top = margin + (height - margin - 6 - cell * (box.z1 - box.z0)) / 2;

  const map: ArenaMap = {
    ctx, cell, box,
    x: bx => left + (bx - box.x0) * cell,
    z: bz => top + (bz - box.z0) * cell,
    toBlock: (px, py) => ({ x: box.x0 + (px - left) / cell, z: box.z0 + (py - top) / cell }),
  };

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#0e0e12'; ctx.fillRect(map.x(box.x0), map.z(box.z0), cell * (box.x1 - box.x0), cell * (box.z1 - box.z0));
  ctx.font = '10px ui-monospace, Menlo, monospace'; ctx.fillStyle = '#85858e';
  const labelEvery = LABEL_EVERY * 2 ** Math.max(0, Math.ceil(Math.log2(LABEL_PX / (cell * LABEL_EVERY))));

  for (let x = box.x0; x <= box.x1; x++) {
    const major = x % LABEL_EVERY === 0;

    if (!major && cell < 5) continue;
    ctx.strokeStyle = major ? '#2a2a33' : '#17171d'; ctx.beginPath(); ctx.moveTo(map.x(x), map.z(box.z0)); ctx.lineTo(map.x(x), map.z(box.z1)); ctx.stroke();

    if (x % labelEvery === 0 && x !== box.x0) { ctx.textAlign = 'center'; ctx.fillText(String(x), map.x(x), map.z(box.z0) - 6); }
  }

  for (let z = box.z0; z <= box.z1; z++) {
    const major = z % LABEL_EVERY === 0;

    if (!major && cell < 5) continue;
    ctx.strokeStyle = major ? '#2a2a33' : '#17171d'; ctx.beginPath(); ctx.moveTo(map.x(box.x0), map.z(z)); ctx.lineTo(map.x(box.x1), map.z(z)); ctx.stroke();

    if (z % labelEvery === 0 && z !== box.z0) { ctx.textAlign = 'right'; ctx.fillText(String(z), map.x(box.x0) - 4, map.z(z) + 3); }
  }

  ctx.textAlign = 'right'; ctx.fillStyle = '#c792ea'; ctx.fillText('z╲x', map.x(box.x0) - 4, map.z(box.z0) - 6);

  return map;
}

export function region(map: ArenaMap, r: Region): void {
  const { ctx, box } = map;
  ctx.save();
  ctx.beginPath(); ctx.rect(map.x(box.x0), map.z(box.z0), (box.x1 - box.x0) * map.cell, (box.z1 - box.z0) * map.cell); ctx.clip();
  ctx.setLineDash([5, 4]); ctx.strokeStyle = '#4a3560'; ctx.lineWidth = 1.5;
  ctx.strokeRect(map.x(r[0]), map.z(r[2]), (r[3] + 1 - r[0]) * map.cell, (r[5] + 1 - r[2]) * map.cell);
  ctx.restore();
}
