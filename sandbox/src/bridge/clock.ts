/** What the code under test reads time from. Tests replace it with a `VirtualClock` (`test/sim/virtual-clock.ts`). */
export type Clock = { now(): number; sleep(ms: number): Promise<void> };

export const systemClock: Clock = { now: () => Math.round(performance.now()), sleep: (ms) => Bun.sleep(ms) };
