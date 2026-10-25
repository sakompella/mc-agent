import type { Bash, Eval, Execution, Job, MomentOf, Run } from './run.ts';

/** What the code pane shows: a program an execution ran, a bash command, and in older runs a REPL evaluation or a job. */
export const CODE = ['eval', 'job', 'bash', 'execution'] as const;

export type Code = MomentOf<typeof CODE[number]>;

const isCode = (m: Run['moments'][number]): m is Code => CODE.some(kind => kind === m.kind);

/** The code pane at one time: the newest code moment up to it, its place among them, whether it is still running and the text it shows. */
export interface CodePane {
  moment: Code;
  index: number;
  count: number;
  running: boolean;
  status: string;
  text: string;
  previous: string | null | undefined;
}

/** A moment with no end is running while the run is; in a run that has stopped it was interrupted. */
const unended = (r: Run): string => r.status === 'running' ? 'running' : 'interrupted';

function shown(r: Run, m: Code, earlier: readonly Code[]): Pick<CodePane, 'text' | 'previous'> {
  switch (m.kind) {
    case 'eval': return { text: m.code, previous: earlier.find((x): x is Eval => x.kind === 'eval')?.code };
    case 'job': return { text: m.source ?? '(the job\'s source was not recorded)', previous: earlier.find((x): x is Job => x.kind === 'job')?.source };
    case 'bash': return { text: m.command, previous: earlier.find((x): x is Bash => x.kind === 'bash')?.command };
    case 'execution': {
      const missing = m.end != null ? '(the source was not recorded)' : r.status === 'running' ? '(the source is recorded when the execution ends)' : '(the run stopped before the execution ended, so its source was not recorded)';

      return { text: m.source ?? missing, previous: earlier.find((x): x is Execution => x.kind === 'execution' && x.program === m.program)?.source };
    }
  }
}

function ended(r: Run, m: Code): string {
  switch (m.kind) {
    case 'eval': return m.ok ? 'ok' : 'error';
    case 'job': return m.state ?? '?';
    case 'bash': return m.status ?? unended(r);
    case 'execution': return m.end == null ? unended(r) : 'ended';
  }
}

export function codePane(r: Run, at: number): CodePane | null {
  const codes = r.moments.filter(isCode);
  const index = codes.findLastIndex(m => m.at <= at);
  const moment = codes[index];

  if (moment === undefined) return null;

  const running = moment.end == null ? r.status === 'running' : moment.end > at;

  return { moment, index, count: codes.length, running, status: running ? 'running' : ended(r, moment), ...shown(r, moment, codes.slice(0, index).reverse()) };
}
