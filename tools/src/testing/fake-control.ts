import { Effect, Schema, type Scope } from "effect";
import type { Json } from "../bridge.ts";
import { healthResponse } from "./fake-bridge.ts";

/** How old the client's latest tick is in `GET /health` (`tick_age_ms`), and the frame `GET /frame` serves (`X-Age-Ms`); undefined before the first tick, or the first frame. */
export interface Ages {
	readonly tickMs: number | undefined;
	readonly frameMs: number | undefined;
}

export interface FakeMod {
	readonly url: string;
	sent(path: string): ReadonlyArray<Json>;
	inputs(): ReadonlyArray<SentInput>;
	readonly sessions: () => number;
	/** What the next renewal is answered with, instead of a fresh lease. */
	renewWith(answer: Json | undefined): void;
	/** What `GET /stats` answers, and how many times `POST /stats/reset` was sent. */
	statsAre(stats: Json): void;
	resets(): number;
	/** What `GET /screen` says is open, and a `close_screen` tap the tick applies closes it, except the death screen, which `respawn` closes. */
	screenIs(kind: string): void;
	screen(): string;
	/** The state the tick gives each input from now on; an input with nothing in it is never `rejected`, as there is nothing in it to refuse. */
	tickGives(state: "applied" | "queued" | "rejected"): void;
	agesAre(ages: Ages): void;
	/** The time between the client's last two ticks that `/control/status` reports (`tickIntervalMs`); 50, a client at 20 ticks a second, until set. */
	paceIs(tickIntervalMs: number): void;
	/** Answers every request to `path` with `status` from now on, as the mod answers a wrong token or a request it does not take; none answers them all again. */
	refuses(refusal: { readonly path: string; readonly status: number } | undefined): void;
}

const Body = Schema.Struct({ session: Schema.optional(Schema.String), commandId: Schema.optional(Schema.String) });

const Input = Schema.Struct({ session: Schema.String, generation: Schema.Int, sequence: Schema.Int, input: Schema.Unknown });

export type SentInput = Schema.Schema.Type<typeof Input>;

type Tick = "applied" | "queued" | "rejected";

/** The fields of an input the fake reads. */
interface Input {
	readonly tap?: ReadonlyArray<string>;
}

/** An input with nothing in it is never rejected, as there is nothing in it to refuse. */
const stateGiven = (tick: Tick, input: Input): Tick => (tick === "rejected" && Object.keys(input).length === 0 ? "applied" : tick);

/** `GET /frame` of a client with `ages` at `nowMs`: its newest frame, whatever its tick's age, or 503 before its first frame, as the mod answers. */
const frameResponse = (ages: Ages, nowMs: number): Response =>
	ages.frameMs === undefined
		? new Response("No frame yet", { status: 503 })
		: new Response("jpeg", {
				headers: {
					"X-Frame-Id": "1",
					"X-Screen-Id": "1",
					"X-Captured-At-Ms": String(nowMs - ages.frameMs),
					"X-Age-Ms": String(ages.frameMs),
					"X-Encode-Ms": "1",
					"X-Source-Width": "854",
					"X-Source-Height": "480",
				},
			});

/** The mod's control routes as the evaluator's scripts meet them: acquire, renew, input, status and release, with its health, screen and frames. */
export const fakeMod = (): Effect.Effect<FakeMod, never, Scope.Scope> =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const calls: Array<{ readonly path: string; readonly body: Json }> = [];
			const commands: Array<Json> = [];
			let sessions = 0;
			let renewAnswer: Json | undefined;
			let tick: "applied" | "queued" | "rejected" = "applied";
			let stats: Json = {};
			let screen = "world";
			let ages: Ages = { tickMs: 20, frameMs: 30 };
			let tickIntervalMs = 50;
			let refusal: { readonly path: string; readonly status: number } | undefined;
			const stamp = { boot: "b", nowMs: 1000 };

			/** What a GET of `path` answers. */
			const read = (path: string): Response => {
				if (path === "/stats") return Response.json(stats);

				if (path === "/health") return healthResponse(ages.tickMs);

				if (path === "/frame") return frameResponse(ages, stamp.nowMs);

				return path === "/screen" ? Response.json({ screen_id: 1, screen }) : Response.json({ ...stamp, commands, tickIntervalMs });
			};

			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				async fetch(request) {
					const path = new URL(request.url).pathname;

					if (path === refusal?.path) return new Response("refused", { status: refusal.status });

					if (request.method === "GET") return read(path);

					const text = await request.text();
					const body = Schema.decodeUnknownSync(Schema.fromJsonString(Body))(text);

					calls.push({ path, body: JSON.parse(text) });

					if (path === "/control/acquire") {
						sessions += 1;

						return Response.json({ ...stamp, session: `s${sessions}`, generation: sessions, lease: { id: "l", expiresAtMs: 6000 } });
					}

					if (path === "/control/renew") return Response.json(renewAnswer ?? { ...stamp, session: body.session ?? "", generation: sessions, lease: { id: "l2", expiresAtMs: 6000 } });

					if (path === "/input") {
						const receipt = { ...stamp, commandId: body.commandId ?? "", duplicate: false, result: "admitted", seq: 1 };

						const input: Input = JSON.parse(text).input ?? {};

						commands.push({ receipt, state: stateGiven(tick, input) });

						const taps = input.tap ?? [];

						if (tick === "applied" && taps.includes("respawn") && screen === "death") screen = "world";

						if (tick === "applied" && taps.includes("close_screen") && screen !== "death") screen = "world";

						return Response.json(receipt, { status: 202 });
					}

					return Response.json(stamp);
				},
			});

			return {
				server,
				mod: {
					url: `http://127.0.0.1:${server.port}`,
					sent: (path: string) => calls.flatMap((call) => (call.path === path ? [call.body] : [])),
					inputs: () => calls.flatMap((call) => (call.path === "/input" ? [Schema.decodeUnknownSync(Input)(call.body)] : [])),
					sessions: () => sessions,
					renewWith: (answer: Json | undefined) => void (renewAnswer = answer),
					screenIs: (kind: string) => void (screen = kind),
					screen: () => screen,
					tickGives: (state: "applied" | "queued" | "rejected") => void (tick = state),
					agesAre: (answer: Ages) => void (ages = answer),
					paceIs: (answer: number) => void (tickIntervalMs = answer),
					refuses: (answer: { readonly path: string; readonly status: number } | undefined) => void (refusal = answer),
					statsAre: (answer: Json) => void (stats = answer),
					resets: () => calls.filter((call) => call.path === "/stats/reset").length,
				} satisfies FakeMod,
			};
		}),
		({ server }) => Effect.promise(() => server.stop(true)),
	).pipe(Effect.map(({ mod }) => mod));
