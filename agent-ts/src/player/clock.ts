/** What the code under test reads time from. Tests replace it with a `VirtualClock`. */
export type Clock = { now(): number; sleep(ms: number): Promise<void> };

export const systemClock: Clock = { now: () => Math.round(performance.now()), sleep: (ms) => Bun.sleep(ms) };

/** A simulated run exceeded its own limit. It is a bug in a test or in the code under it, not an expected failure. */
export class DeadlineExceeded extends Error {
	override readonly name = "DeadlineExceeded";
}

export type ClockLimits = {
	/** The most virtual time a clock may reach. */
	virtualMs: number;
	/** The most real time a clock may spend advancing. */
	wallMs: number;
	/** The most timers one `advance` may fire. It catches a loop that sleeps for no time. */
	timers: number;
};

export const DEFAULT_LIMITS: ClockLimits = { virtualMs: 4 * 3_600_000, wallMs: 120_000, timers: 5_000_000 };

/**
 * Time that moves only when `advance` says so. Sleeps wake in order, and each wake lets the awaited work run before the next one fires,
 * so a simulated hour of timers and model calls runs in order and without real waiting. Every run has a hard deadline in virtual and
 * in real time: awaiting a sleep that nothing advances is the bug that once hung a run for two hours.
 */
export class VirtualClock implements Clock {
	private t: number;
	private timers: { at: number; order: number; wake: () => void }[] = [];
	private order = 0;
	private readonly startedWall = performance.now();

	constructor(
		start = 0,
		private readonly limits: ClockLimits = DEFAULT_LIMITS,
	) {
		this.t = start;
	}

	now = (): number => this.t;

	sleep = (ms: number): Promise<void> =>
		ms <= 0
			? Promise.resolve()
			: new Promise<void>((resolve) => {
					this.timers.push({ at: this.t + ms, order: this.order++, wake: resolve });
				});

	/** Lets pending promise work finish: a run of microtask turns, then macrotasks for work that waits on real I/O. */
	async settle(): Promise<void> {
		for (let i = 0; i < 12; i++) await Promise.resolve();

		for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	}

	private check(): void {
		if (this.t > this.limits.virtualMs) throw new DeadlineExceeded(`virtual time passed ${this.limits.virtualMs} ms`);

		if (performance.now() - this.startedWall > this.limits.wallMs) throw new DeadlineExceeded(`real time passed ${this.limits.wallMs} ms`);
	}

	async advance(ms: number): Promise<void> {
		const target = this.t + ms;
		let fired = 0;
		await this.settle();

		for (;;) {
			this.check();
			const next = this.timers.reduce<number | null>((min, timer) => (timer.at <= target && (min === null || timer.at < min) ? timer.at : min), null);

			if (next === null) break;
			this.t = next;
			const due = this.timers.filter((timer) => timer.at <= next).sort((a, b) => a.order - b.order);
			this.timers = this.timers.filter((timer) => timer.at > next);
			fired += due.length;

			if (fired > this.limits.timers) throw new DeadlineExceeded(`more than ${this.limits.timers} timers fired in one advance`);

			for (const timer of due) timer.wake();
			await this.settle();
		}

		this.t = target;
		this.check();
	}

	/** Advances in steps of `stepMs`. */
	async run(ms: number, stepMs = 50): Promise<void> {
		for (let left = ms; left > 0; left -= stepMs) await this.advance(Math.min(stepMs, left));
	}

	/**
	 * Waits for a promise that depends on this clock, moving time forward in small steps until it settles. Without it, a call that sleeps
	 * on the clock while nothing advances the clock never returns. Past `maxMs` of virtual time it throws.
	 */
	async until<T>(work: Promise<T>, maxMs = 60_000, stepMs = 5): Promise<T> {
		let done = false;

		const tracked = work.finally(() => {
			done = true;
		});

		tracked.catch(() => undefined);
		const started = this.t;

		while (!done) {
			if (this.t - started > maxMs) throw new DeadlineExceeded(`the awaited work did not finish in ${maxMs} virtual ms`);
			await this.advance(stepMs);
		}

		return tracked;
	}
}
