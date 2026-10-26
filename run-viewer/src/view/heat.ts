// The heatmap page's runs: adding up the cells of the runs it shows, which runs those are, and how each is labelled.
import { type Box, bounds } from './arena-map.ts';
import type { Region } from '../wire.ts';

/** A block column's heat: `dwellS` seconds the feet were in it, `visits` times a run came into it. */
export interface Cell {
  x: number;
  z: number;
  dwellS: number;
  visits: number;
}

/** What adding up a run's heat reads of it. */
export interface Counted {
  readonly id: string;
  readonly region: Region | null;
  readonly cells: ReadonlyArray<Readonly<Cell>>;
}

export const column = (x: number, z: number): string => `${x},${z}`;

/** The runs' cells added up, by `column`. */
export function sum(runs: readonly Counted[]): Map<string, Cell> {
  const columns = new Map<string, Cell>();

  for (const run of runs) {
    for (const c of run.cells) {
      const key = column(c.x, c.z), seen = columns.get(key);

      if (seen) { seen.dwellS += c.dwellS; seen.visits += c.visits; } else columns.set(key, { ...c });
    }
  }

  return columns;
}

/** The runs to hide so that only `id` shows, or none when only `id` shows already. */
export function only(ids: readonly string[], hidden: ReadonlySet<string>, id: string): Set<string> {
  const others = ids.filter(other => other !== id);

  return others.every(other => hidden.has(other)) && !hidden.has(id) ? new Set() : new Set(others);
}

export function toggled<T>(set: ReadonlySet<T>, item: T): Set<T> {
  const next = new Set(set);

  if (!next.delete(item)) next.add(item);

  return next;
}

/** Hues a golden angle apart, so neighbours in the list differ most. */
export const colour = (index: number): string => `hsl(${Math.round(index * 137.508) % 360} 85% 62%)`;

const clock = (s: number): string => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function outcome(run: { readonly done: boolean; readonly timeToDoneS: number | null; readonly end: string | null; readonly runS: number | null }): string {
  if (run.done) return `done ${clock(run.timeToDoneS ?? 0)}`;

  const end = run.end === 'time' ? 'out of time' : run.end;

  return [end, run.runS == null ? null : clock(run.runS)].filter(part => part != null).join(' ');
}

/** What drawing the heatmap needs, worked out once for its runs and the ones hidden rather than on every draw. */
export interface Tally<R extends Counted> {
  runs: readonly R[];
  box: Box;
  regions: Region[];
  colours: ReadonlyMap<string, string>;
  shown: R[];
  cells: ReadonlyMap<string, Cell>;
  max: Readonly<Record<'dwellS' | 'visits', number>>;
}

export function tally<R extends Counted>(runs: readonly R[], hidden: ReadonlySet<string>): Tally<R> {
  const regions = [...new Map(runs.flatMap(r => r.region ? [[r.region.join(), r.region] as const] : [])).values()];
  const everywhere = [...sum(runs).values()].map(c => ({ x: c.x + 0.5, z: c.z + 0.5 }));
  const shown = runs.filter(r => !hidden.has(r.id)), cells = sum(shown);
  const max = { dwellS: 1e-9, visits: 1e-9 };

  for (const c of cells.values()) { max.dwellS = Math.max(max.dwellS, c.dwellS); max.visits = Math.max(max.visits, c.visits); }

  return { runs, box: bounds(regions, everywhere), regions, colours: new Map(runs.map((r, i) => [r.id, colour(runs.length - 1 - i)])), shown, cells, max };
}
