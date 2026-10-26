/** Where times fall on the timeline. A stretch longer than `IDLE_MS` with no activity is folded to `FOLD_MS`, so a run that sat idle until its time cap does not squeeze its activity into the start of the bar. */
export const IDLE_MS = 90_000;

export const FOLD_MS = 15_000;

export interface Fold {
  start: number;
  end: number;
}

export interface Scale {
  folds: Fold[];
  /** A time's place on the bar, 0 at the start and 1 at the end. */
  pos(at: number): number;
  /** The time at a place on the bar. */
  at(pos: number): number;
}

export function scale(start: number, end: number, activity: readonly number[]): Scale {
  const points = [start, ...activity.filter(at => at > start && at < end).toSorted((a, b) => a - b), end];

  const folds = points.slice(1).flatMap((at, i) => {
    const before = points[i] ?? start;

    return at - before > IDLE_MS ? [{ start: before, end: at }] : [];
  });

  const shown = (at: number): number => folds.reduce((t, f) => t - Math.max(0, Math.min(at, f.end) - f.start) * (1 - FOLD_MS / (f.end - f.start)), at - start);
  const total = shown(end);

  return {
    folds,
    pos: at => total > 0 ? shown(Math.min(Math.max(at, start), end)) / total : 0,
    at: pos => {
      let wanted = Math.min(Math.max(pos, 0), 1) * total, from = start;

      for (const f of folds) {
        if (wanted <= f.start - from) break;
        wanted -= f.start - from;

        if (wanted <= FOLD_MS) return f.start + wanted / FOLD_MS * (f.end - f.start);
        wanted -= FOLD_MS; from = f.end;
      }

      return Math.min(from + wanted, end);
    },
  };
}
