import type { Run } from '../wire.ts';
import type { Kind, MomentOf } from './steps.ts';

/** The newest moment of `kinds` up to `at`. Of several at that same time, the look showing `picked` when there is one, else the last: several looks share a time when a model call sends several images or a `parallel` call reads several. */
export function shownAt<K extends Kind>(r: Run, kinds: readonly K[], at: number, picked: string | null = null): MomentOf<K> | null {
  const isShown = (m: Run['moments'][number]): m is MomentOf<K> => kinds.some(kind => kind === m.kind);
  let found: MomentOf<K> | null = null;

  for (const m of r.moments) {
    if (m.at > at) break;

    if (isShown(m)) found = m;
  }

  const newest = found;

  if (newest === null || picked === null) return newest;

  const chosen = r.moments.find(m => m.kind === 'look' && m.at === newest.at && m.image === picked);

  return chosen !== undefined && isShown(chosen) ? chosen : newest;
}
