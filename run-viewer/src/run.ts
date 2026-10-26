// What server.py serves to the papercuts and heatmap pages: tracks.py's Heatmap and papercuts.py's Item and Decision. Keep them in step with those TypedDicts.

/** An arena region as `result.json` gives it: x0, y0, z0, x1, y1, z1, corners inclusive. */
export type Region = readonly [number, number, number, number, number, number];

export interface Cell {
  x: number;
  z: number;
  dwellS: number;
  visits: number;
}

export interface TrackedRun {
  id: string;
  task: string | null;
  scene: string;
  agent: string;
  label: string | null;
  set: string;
  frame: string | null;
  date: string;
  region: Region | null;
  end: string | null;
  done: boolean;
  timeToDoneS: number | null;
  runS: number | null;
}

/** A chosen run with its own cells and its path: where the feet came into each column, then where they ended. */
export interface HeatRun extends TrackedRun {
  replay: boolean;
  sampleS: number;
  cells: Cell[];
  path: (readonly [number, number])[];
}

export type Choice = 'task' | 'scene' | 'agent' | 'frame';

export interface Heatmap {
  runs: HeatRun[];
  options: Readonly<Record<Choice, string[]>>;
}

export type Verdict = 'fixed' | 'rejected' | 'not-a-bug' | 'waiting';

export interface Decision {
  report: string;
  decision: Verdict;
  reason: string;
  evidence: string;
  commit: string | null;
  at: string;
}

export interface Papercut {
  id: string;
  run: string;
  at: number;
  offsetS: number;
  summary: string;
  expected: string;
  happened: string;
  reproduce: string | null;
  decision: Decision | null;
}
