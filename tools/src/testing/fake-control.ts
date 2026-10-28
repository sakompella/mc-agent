import { Effect, Schema, type Scope } from "effect";
import type { Json } from "../bridge.ts";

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
	/** The state the tick gives each input from now on. */
	tickGives(state: "applied" | "queued" | "rejected"): void;
}

const Body = Schema.Struct({ session: Schema.optional(Schema.String), commandId: Schema.optional(Schema.String) });

const Input = Schema.Struct({ session: Schema.String, generation: Schema.Int, sequence: Schema.Int, input: Schema.Unknown });

export type SentInput = Schema.Schema.Type<typeof Input>;

/** The mod's control routes as the evaluator's scripts meet them: acquire, renew, input, status and release. */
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
			const stamp = { boot: "b", nowMs: 1000 };

			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				async fetch(request) {
					const path = new URL(request.url).pathname;

					if (request.method === "GET") {
						if (path === "/stats") return Response.json(stats);

						return path === "/screen" ? Response.json({ screen_id: 1, screen }) : Response.json({ ...stamp, commands });
					}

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

						commands.push({ receipt, state: tick });

						const taps: ReadonlyArray<string> = JSON.parse(text).input?.tap ?? [];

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
					statsAre: (answer: Json) => void (stats = answer),
					resets: () => calls.filter((call) => call.path === "/stats/reset").length,
				} satisfies FakeMod,
			};
		}),
		({ server }) => Effect.promise(() => server.stop(true)),
	).pipe(Effect.map(({ mod }) => mod));
