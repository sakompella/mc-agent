/** Where times fall on the timeline. A stretch longer than `IDLE_MS` in which nothing is happening (no operation running, none starting) is folded to `FOLD_MS`, so a run that sat idle until its time cap does not squeeze its activity into the start of the bar. */
export const IDLE_MS = 90_000;

export const FOLD_MS = 15_000;

export interface Fold {
  start: number;
  end: number;
}

/** When something was happening: a moment is from its start to its end, or just its start. */
export type Activity = readonly [number, number];

export interface Scale {
  /** The first and last time on the bar. */
  start: number;
  end: number;
  /** The bar's length in shown time: real time with each fold counted as `FOLD_MS`. */
  length: number;
  folds: Fold[];
  /** A time's place on the bar, 0 at the start and 1 at the end. */
  pos(at: number): number;
  /** The time at a place on the bar. */
  at(pos: number): number;
}

/** The stretches longer than `IDLE_MS` between `start` and `end` that no activity covers. */
function idle(start: number, end: number, activity: readonly Activity[]): Fold[] {
  const folds: Fold[] = [];
  let busyUntil = start;

  for (const [from, to] of [...activity, [end, end] as const].toSorted((a, b) => a[0] - b[0])) {
    if (from - busyUntil > IDLE_MS) folds.push({ start: busyUntil, end: Math.min(from, end) });
    busyUntil = Math.max(busyUntil, Math.min(to, end));
  }

  return folds.filter(f => f.end - f.start > IDLE_MS);
}

export function scale(start: number, end: number, activity: readonly Activity[]): Scale {
  const folds = idle(start, end, activity);
  const shown = (at: number): number => folds.reduce((t, f) => t - Math.max(0, Math.min(at, f.end) - f.start) * (1 - FOLD_MS / (f.end - f.start)), at - start);
  const total = shown(end);

  return {
    start, end, length: total, folds,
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

/** The part of `bar` that is `span` of shown time long and starts at `from`, kept inside the bar; the whole bar when it is no longer than `span`. Its `pos` and `at` are places on the window, 0 at its left and 1 at its right. */
export function windowOf(bar: Scale, from: number, span: number): Scale {
  if (span >= bar.length) return bar;

  const left = Math.min(Math.max(bar.pos(from) * bar.length, 0), bar.length - span) / bar.length, width = span / bar.length;
  const start = bar.at(left), end = bar.at(left + width);

  return {
    start, end, length: span,
    folds: bar.folds.filter(f => f.end > start && f.start < end),
    pos: at => (bar.pos(at) - left) / width,
    at: pos => bar.at(left + Math.min(Math.max(pos, 0), 1) * width),
  };
}

/** Where a window `span` long starts when `at` is in its middle. */
export const centredOn = (bar: Scale, at: number, span: number): number => bar.at(bar.pos(at) - span / bar.length / 2);
