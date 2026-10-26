// The heatmap page's runs: adding up the cells of the runs it shows, which runs those are, and how each is labelled.
import type { Cell, HeatRun, TrackedRun } from './run.ts';

export function sum(runs: readonly HeatRun[]): Cell[] {
  const columns = new Map<string, Cell>();

  for (const run of runs) {
    for (const c of run.cells) {
      const key = `${c.x},${c.z}`, seen = columns.get(key);
      columns.set(key, seen ? { ...seen, dwellS: seen.dwellS + c.dwellS, visits: seen.visits + c.visits } : { ...c });
    }
  }

  return [...columns.values()];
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

export function outcome(run: TrackedRun): string {
  if (run.done) return `done ${clock(run.timeToDoneS ?? 0)}`;

  const end = run.end === 'time' ? 'out of time' : run.end;

  return [end, run.runS == null ? null : clock(run.runS)].filter(part => part != null).join(' ');
}
