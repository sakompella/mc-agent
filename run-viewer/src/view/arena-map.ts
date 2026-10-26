// A plain top-down grid of block coordinates for the run viewer's evaluator maps: x grows east (right), z grows south (down).
import { Canvas } from 'foldkit';
import type { Region } from '../wire.ts';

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

export interface ArenaMap extends Placement {
  ctx: CanvasRenderingContext2D;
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

/** Where a map of `box` falls on a `width` by `height` drawing: the size of a block, and block coordinates to pixels and back. Room is left for labels at the top and left. */
export interface Placement {
  cell: number;
  box: Box;
  x: (bx: number) => number;
  z: (bz: number) => number;
  toBlock: (px: number, py: number) => Point;
}

export function place(box: Box, width: number, height: number): Placement {
  const margin = 26;
  const cell = Math.min((width - margin - 14) / (box.x1 - box.x0), (height - margin - 6) / (box.z1 - box.z0));
  const left = margin + (width - margin - 14 - cell * (box.x1 - box.x0)) / 2, top = margin + (height - margin - 6 - cell * (box.z1 - box.z0)) / 2;

  return {
    cell, box,
    x: bx => left + (bx - box.x0) * cell,
    z: bz => top + (bz - box.z0) * cell,
    toBlock: (px, py) => ({ x: box.x0 + (px - left) / cell, z: box.z0 + (py - top) / cell }),
  };
}

/** The x and z of the grid lines a map draws: every block when blocks are 5 pixels or more, else every `LABEL_EVERY`; `labelled` are the ones with a coordinate beside them. */
export function gridLines(map: Placement, from: number, to: number): { at: number; major: boolean; labelled: boolean }[] {
  const labelEvery = LABEL_EVERY * 2 ** Math.max(0, Math.ceil(Math.log2(LABEL_PX / (map.cell * LABEL_EVERY))));
  const lines = [];

  for (let at = from; at <= to; at++) {
    const major = at % LABEL_EVERY === 0;

    if (major || map.cell >= 5) lines.push({ at, major, labelled: at % labelEvery === 0 && at !== from });
  }

  return lines;
}

const LABEL_FONT = '10px ui-monospace, Menlo, monospace';

/** The grid as canvas shapes: the box's ground, its lines and their coordinates. */
export const grid = (map: Placement) => {
  const { box } = map;

  return [
    Canvas.Rect({ x: map.x(box.x0), y: map.z(box.z0), width: map.cell * (box.x1 - box.x0), height: map.cell * (box.z1 - box.z0), fill: '#0e0e12' }),
    ...gridLines(map, box.x0, box.x1).flatMap(({ at, major, labelled }) => [
      Canvas.Path({ instructions: [Canvas.MoveTo({ x: map.x(at), y: map.z(box.z0) }), Canvas.LineTo({ x: map.x(at), y: map.z(box.z1) })], stroke: major ? '#2a2a33' : '#17171d', lineWidth: 1 }),
      ...(labelled ? [Canvas.Text({ x: map.x(at), y: map.z(box.z0) - 6, content: String(at), font: LABEL_FONT, fill: '#85858e', align: 'Center' })] : []),
    ]),
    ...gridLines(map, box.z0, box.z1).flatMap(({ at, major, labelled }) => [
      Canvas.Path({ instructions: [Canvas.MoveTo({ x: map.x(box.x0), y: map.z(at) }), Canvas.LineTo({ x: map.x(box.x1), y: map.z(at) })], stroke: major ? '#2a2a33' : '#17171d', lineWidth: 1 }),
      ...(labelled ? [Canvas.Text({ x: map.x(box.x0) - 4, y: map.z(at) + 3, content: String(at), font: LABEL_FONT, fill: '#85858e', align: 'Right' })] : []),
    ]),
    Canvas.Text({ x: map.x(box.x0) - 4, y: map.z(box.z0) - 6, content: 'z╲x', font: LABEL_FONT, fill: '#c792ea', align: 'Right' }),
  ];
};

export function frame(canvas: HTMLCanvasElement, box: Box): ArenaMap {
  const ratio = devicePixelRatio || 1, width = canvas.clientWidth, height = canvas.clientHeight;
  canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');

  if (!ctx) throw new Error('the canvas has no 2d context');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const map: ArenaMap = { ctx, ...place(box, width, height) };

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#0e0e12'; ctx.fillRect(map.x(box.x0), map.z(box.z0), map.cell * (box.x1 - box.x0), map.cell * (box.z1 - box.z0));
  ctx.font = '10px ui-monospace, Menlo, monospace'; ctx.fillStyle = '#85858e';

  for (const { at: x, major, labelled } of gridLines(map, box.x0, box.x1)) {
    ctx.strokeStyle = major ? '#2a2a33' : '#17171d'; ctx.beginPath(); ctx.moveTo(map.x(x), map.z(box.z0)); ctx.lineTo(map.x(x), map.z(box.z1)); ctx.stroke();

    if (labelled) { ctx.textAlign = 'center'; ctx.fillText(String(x), map.x(x), map.z(box.z0) - 6); }
  }

  for (const { at: z, major, labelled } of gridLines(map, box.z0, box.z1)) {
    ctx.strokeStyle = major ? '#2a2a33' : '#17171d'; ctx.beginPath(); ctx.moveTo(map.x(box.x0), map.z(z)); ctx.lineTo(map.x(box.x1), map.z(z)); ctx.stroke();

    if (labelled) { ctx.textAlign = 'right'; ctx.fillText(String(z), map.x(box.x0) - 4, map.z(z) + 3); }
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
