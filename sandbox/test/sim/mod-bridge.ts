import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { InputBody } from "../../src/bridge/bridge-port.ts";

const FRAME = new Uint8Array(readFileSync(join(import.meta.dir, "..", "fixtures", "frame.png")));

type Body = { session?: string; leaseId?: string; leaseMs?: number; commandId?: string; input?: InputBody };

/**
 * A bridge mod with control routes (mod/README.md, "Control session") over real HTTP, for a runtime in another process: one session at a time with a lease that lapses unless renewed,
 * holds that end at their `hold_ms`, every admitted command applied at once (a look turned in full), and a fixed frame. `session` and `held` are what the mod holds now,
 * and `inputs` the input of every command it admitted, oldest first.
 */
export class ModBridge {
	private current: { id: string; lease: string; expiresAt: number } | null = null;
	private generation = 1;
	private previousLease: string | null = null;
	private sessions = 0;
	private hold: { keys: string[]; until: number } | null = null;
	private readonly commands: { receipt: object; state: "applied"; appliedAtMs: number; turn?: { yawDeg: number; pitchDeg: number } }[] = [];
	private readonly server: ReturnType<typeof Bun.serve>;
	readonly inputs: InputBody[] = [];
	/** While true `POST /control/release` answers 500 and changes nothing, as a mod failing inside would. */
	failRelease = false;

	/** Binds 127.0.0.1 itself, not every address: another program's listener on the same loopback port would otherwise answer in its place. */
	constructor(
		readonly token: string,
		port = 0,
	) {
		this.server = Bun.serve({ hostname: "127.0.0.1", port, fetch: (request) => this.handle(request) });
	}

	get url(): string {
		return `http://127.0.0.1:${this.server.port}`;
	}

	get session(): string | null {
		this.lapse();

		return this.current?.id ?? null;
	}

	get held(): string[] {
		this.lapse();

		return this.hold === null ? [] : this.hold.keys;
	}

	/** Takes control as another process would, holding `keys` for a minute, and answers its session. */
	acquire(keys: string[] = []): string {
		this.current = { id: `session-${++this.sessions}`, lease: "lease", expiresAt: Date.now() + 60_000 };
		this.hold = keys.length === 0 ? null : { keys, until: Date.now() + 60_000 };

		return this.current.id;
	}

	/** Ends the session as a lapsed lease does. */
	end(): void {
		this.current = null;
		this.hold = null;
	}

	stop(): void {
		void this.server.stop(true);
	}

	private lapse(): void {
		const now = Date.now();

		if (this.current !== null && now > this.current.expiresAt) {
			this.current = null;
			this.hold = null;
		}

		if (this.hold !== null && now > this.hold.until) this.hold = null;
	}

	protected async handle(request: Request): Promise<Response> {
		if (request.headers.get("Authorization") !== `Bearer ${this.token}`) return new Response("no", { status: 401 });
		this.lapse();
		const path = new URL(request.url).pathname;
		const now = Date.now();
		const stamp = { boot: "mod-boot", nowMs: now };

		if (path === "/health") return Response.json({ ok: true });

		if (path === "/frame") return new Response(FRAME, { headers: { "X-Frame-Id": String(now), "X-Age-Ms": "5", "X-Captured-At-Ms": String(now - 5) } });

		if (path === "/chat") return request.method === "GET" ? Response.json({ boot: "mod-boot", oldest: 1, newest: 0, events: [] }) : Response.json({ ok: true, id: "chat", duplicate: false });

		if (path === "/control/status")
			return Response.json({ ...stamp, session: this.current?.id ?? null, generation: this.generation, lease: null, commands: this.commands.slice(-256), heldKeys: this.held, lastReleaseAtMs: null });

		if (request.method !== "POST") return new Response("", { status: 404 });
		// SAFETY: the runtime's port sends these bodies.
		const body = (await request.json()) as Body;
		const ours = this.current !== null && body.session === this.current.id;
		const rejected = Response.json({ ...stamp, result: "rejected", reason: this.current === null ? "no-session" : "foreign-session" });

		switch (path) {
			case "/control/acquire":
				this.previousLease = null;
				this.current = { id: `session-${++this.sessions}`, lease: `lease-${now}`, expiresAt: now + (body.leaseMs ?? 1000) };
				this.hold = null;

				return Response.json({ ...stamp, session: this.current.id, generation: this.generation, lease: { id: this.current.lease, expiresAtMs: this.current.expiresAt } });
			case "/control/renew": {
				if (!ours || this.current === null) return rejected;

				if (body.leaseId !== this.previousLease) {
					if (body.leaseId !== this.current.lease) return Response.json({ ...stamp, result: "rejected", reason: "bad-request" });
					this.previousLease = this.current.lease;
					this.current = { ...this.current, lease: `lease-${now}`, expiresAt: now + (body.leaseMs ?? 1000) };
				}

				return Response.json({ ...stamp, generation: this.generation, lease: { id: this.current.lease, expiresAtMs: this.current.expiresAt } });
			}

			case "/control/stop":
				if (!ours) return rejected;
				this.generation += 1;
				this.hold = null;

				return Response.json({ ...stamp, generation: this.generation, fencedAtMs: now });
			case "/control/release":
				if (this.failRelease) return new Response("release failed", { status: 500 });

				if (!ours) return rejected;
				this.current = null;
				this.hold = null;

				return Response.json(stamp);
			case "/input": {
				if (!ours) return rejected;
				const receipt = { ...stamp, commandId: body.commandId ?? "", duplicate: false, result: "admitted" };

				if (body.input?.release_all === true) this.hold = null;

				if (body.input?.hold !== undefined) this.hold = body.input.hold.length === 0 ? null : { keys: body.input.hold, until: now + (body.input.hold_ms ?? 0) };
				const look = body.input?.look;
				this.commands.push(
					look === undefined ? { receipt, state: "applied", appliedAtMs: now } : { receipt, state: "applied", appliedAtMs: now, turn: { yawDeg: look.yaw_deg, pitchDeg: look.pitch_deg } },
				);
				this.inputs.push(body.input ?? {});

				return Response.json(receipt, { status: 202 });
			}

			default:
				return new Response("", { status: 404 });
		}
	}
}
