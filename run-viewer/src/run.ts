// What server.py serves: records.py's Run and RunSummary, summaries.py's Summaries, tracks.py's Track and Heatmap, papercuts.py's Item and Decision. Keep them in step with those TypedDicts.

export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

export interface FrameSize {
  width: number;
  height: number;
}

/** An arena region as `result.json` gives it: x0, y0, z0, x1, y1, z1, corners inclusive. */
export type Region = readonly [number, number, number, number, number, number];

export interface Sample {
  at: number;
  x: number;
  y: number;
  z: number;
}

export interface Track {
  sampleS: number;
  samples: Sample[];
  deaths: number[];
}

export interface Milestone {
  name: string;
  at: number;
}

export interface Evaluator {
  task: string;
  set: string | null;
  end: string;
  done: boolean;
  timeToDoneS: number | null;
  runS: number;
  pausedS: number;
  deaths: number | null;
  leftRegionS: number | null;
  milestones: Milestone[];
  region: Region | null;
  track: Track | null;
}

type Tokens = Readonly<Record<string, number>>;

export interface User {
  kind: 'user';
  at: number;
  text: string;
}

export interface Words {
  kind: 'words';
  at: number;
  text: string;
  thinking: string;
}

export interface Eval {
  kind: 'eval';
  at: number;
  end: number;
  code: string;
  takeControl: boolean;
  ok: boolean;
  result: Json;
  logs?: Json[];
  error?: Json;
  elapsedMs?: number | null;
}

export interface Tool {
  kind: 'tool';
  at: number;
  end: number;
  name: string;
  args: Json;
  ok: boolean;
  result: string;
  batch?: string;
  index?: number;
}

export interface Look {
  kind: 'look';
  at: number;
  image: string;
  via: string;
  label: string;
}

export interface Llm {
  kind: 'llm';
  at: number;
  end: number;
  name: string;
  alias: string | null;
  status: string;
  cost: number;
  tokens: Tokens;
  prompt: string | null;
  answer: string | null;
  images: string[];
}

export interface Job {
  kind: 'job';
  at: number;
  end: number | null;
  job: string;
  program: string | null;
  state: string | null;
  endReason: string | null;
  source: string | null;
  stdout: string | null;
  stderr: string | null;
  log: string | null;
}

export interface Bash {
  kind: 'bash';
  at: number;
  end: number | null;
  id: number;
  command: string;
  mode: string;
  span: string;
  status: string | null;
  tail: string | null;
  output: string | null;
}

export interface Execution {
  kind: 'execution';
  at: number;
  end: number | null;
  execution: string;
  program: string | null;
  source: string | null;
  claimedParent: string | null;
  bash: number | null;
  spendUsd: number | null;
}

export interface Frame {
  kind: 'frame';
  at: number;
  image: string;
}

export interface Client {
  kind: 'client';
  at: number;
  image: string;
}

export interface Turn {
  kind: 'turn';
  at: number;
  end: number;
  model: string | null;
  tokens: Tokens;
  cost: number;
  error: Json;
}

export interface Log {
  kind: 'log';
  at: number;
  execution: string | null;
  event: string;
  level: string;
  fields: Json;
}

export type Moment = User | Words | Eval | Tool | Look | Llm | Job | Bash | Execution | Frame | Client | Turn | Log;

export type Kind = Moment['kind'];

export type MomentOf<K extends Kind> = Extract<Moment, { kind: K }>;

export interface Run {
  id: string;
  startedAt: number;
  endedAt: number | null;
  status: string;
  objective: string | null;
  model: string | null;
  set: string | null;
  frameSize: FrameSize | null;
  evaluator: Evaluator | null;
  moments: Moment[];
}

export interface Links {
  bash: number[];
  executions: string[];
  files: string[];
  frames: string[];
}

export interface FileIntent {
  path: string;
  intent: string;
}

/** summaries.py's Summary: what a window of activity from `start` (exclusive) to `end` was meant to do, written by a model, not the agent. */
export interface Summary {
  kind: 'intent' | 'story';
  start: number;
  end: number;
  text: string;
  files: FileIntent[];
  links: Links;
}

export interface Summaries {
  state: 'on' | 'off' | 'capped';
  model: string;
  spend: { calls: number; inputTokens: number; outputTokens: number };
  capTokens: number;
  pending: number;
  error: string | null;
  intents: Summary[];
  stories: Summary[];
}

export interface RunSummary {
  id: string;
  startedAt: number;
  status: string;
  task: string | null;
  objective: string | null;
  set: string | null;
  frameSize: FrameSize | null;
  done: boolean | null;
  timeToDoneS: number | null;
  end: string | null;
}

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
