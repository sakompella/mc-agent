import { Result } from "better-result";
import type { Clock } from "./clock.ts";
import type { Connection } from "./control-wire.ts";
import type { ControlSessionId } from "./ids.ts";
import type { Acquisition, Lease, LeaseEvents, LeaseFactory, RenewalEvent } from "./lease.ts";
import { PortError, type ControlLoss, type PortResult } from "./port.ts";

declare global {
	/** Bun's `Worker` has these. The DOM lib that the run viewer's type check includes types a `Worker` without them. */
	interface Worker {
		ref(): void;
		unref(): void;
	}
}

/** Messages to the lease worker. `timeOrigin` is the owning thread's `performance.timeOrigin`, so the worker's times are on the owner's clock. */
export type ToWorker = { kind: "start"; connection: Connection; leaseMs: number; timeOrigin: number } | { kind: "acquire"; id: number } | { kind: "stop"; id: number };

export type FromWorker =
	| { kind: "acquired"; id: number; result: { ok: true; acquisition: Acquisition } | { ok: false; message: string } }
	| { kind: "stopped"; id: number }
	| { kind: "lost"; loss: ControlLoss }
	| { kind: "renewal"; event: RenewalEvent }
	| { kind: "sampled"; offset: number };

type Reply = Extract<FromWorker, { id: number }> | { kind: "failed"; reason: string };

const WORKER = new URL("./lease-worker.ts", import.meta.url).href;

/**
 * A lease kept by a worker thread of its own (`lease-worker.ts`), so main-loop work that blocks this thread cannot delay a renewal. The worker holds the lease id
 * and its expiry; this side knows only which session it holds, to report it lost if the worker fails. The worker starts at the first acquire. It keeps the process
 * alive only while a request to it is open, so it renews no longer than its process lives.
 */
export const threadLease =
	(connection: Connection, clock: Clock, leaseMs: number, script: string = WORKER): LeaseFactory =>
	(events) =>
		new ThreadLease(connection, clock, leaseMs, events, script);

class ThreadLease implements Lease {
	private worker: Worker | null = null;
	private readonly replies = new Map<number, (reply: Reply) => void>();
	private next = 0;
	private held: ControlSessionId | null = null;
	/** Why the worker is gone; null while it runs or has not started. */
	private gone: string | null = null;

	constructor(
		private readonly connection: Connection,
		private readonly clock: Clock,
		private readonly leaseMs: number,
		private readonly events: LeaseEvents,
		private readonly script: string,
	) {}

	private start(): Worker {
		if (this.worker !== null) return this.worker;
		const worker = new Worker(this.script);
		worker.onmessage = (event: MessageEvent<FromWorker>) => this.heard(event.data);

		worker.onerror = (event) => {
			event.preventDefault();
			this.fail(`lease worker failed: ${event.message}`);
		};

		worker.addEventListener("close", () => this.fail("lease worker exited"));
		worker.unref();
		this.post(worker, { kind: "start", connection: this.connection, leaseMs: this.leaseMs, timeOrigin: performance.timeOrigin });
		this.worker = worker;

		return worker;
	}

	private post(worker: Worker, message: ToWorker): void {
		worker.postMessage(message);
	}

	private heard(message: FromWorker): void {
		switch (message.kind) {
			case "lost":
				if (this.held !== message.loss.session) return;
				this.held = null;
				this.events.lost(message.loss);

				return;
			case "renewal":
				this.events.renewal(message.event);

				return;
			case "sampled":
				this.events.sampled(message.offset);

				return;
			case "acquired":
				if (message.result.ok) this.held = message.result.acquisition.session.id;
				this.answer(message.id, message);

				return;
			case "stopped":
				this.answer(message.id, message);
		}
	}

	private answer(id: number, reply: Reply): void {
		this.replies.get(id)?.(reply);
		this.replies.delete(id);

		if (this.replies.size === 0) this.worker?.unref();
	}

	private ask(message: { kind: "acquire" } | { kind: "stop" }): Promise<Reply> {
		if (this.gone !== null) return Promise.resolve({ kind: "failed", reason: this.gone });
		const worker = this.start();
		const id = this.next++;
		const reply = Promise.withResolvers<Reply>();
		this.replies.set(id, reply.resolve);
		worker.ref();
		this.post(worker, { ...message, id });

		return reply.promise;
	}

	/** The worker is gone: open requests fail, and a held session is lost, once. */
	private fail(reason: string): void {
		if (this.gone !== null) return;
		this.gone = reason;

		for (const resolve of this.replies.values()) resolve({ kind: "failed", reason });
		this.replies.clear();
		this.worker?.terminate();
		const held = this.held;
		this.held = null;

		if (held !== null) this.events.lost({ session: held, at: this.clock.now(), expiresAt: null, reason });
	}

	async acquire(): PortResult<Acquisition> {
		const reply = await this.ask({ kind: "acquire" });

		if (reply.kind === "failed") return Result.err(new PortError({ message: `control session: ${reply.reason}` }));

		if (reply.kind !== "acquired") return Result.err(new PortError({ message: "control session: lease worker answered out of order" }));

		return reply.result.ok ? Result.ok(reply.result.acquisition) : Result.err(new PortError({ message: reply.result.message }));
	}

	/** Stops renewing, then ends the worker. */
	async stop(): Promise<void> {
		if (this.worker === null) return;
		await this.ask({ kind: "stop" });
		this.held = null;
		this.fail("lease stopped");
	}
}
