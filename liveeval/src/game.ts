import type { Rcon, RconUnavailable } from "@lamo/tools/rcon";
import { Context, Effect, type Layer } from "effect";

/** How the evaluator reaches the set's server: each use of `rcon` opens a connection of its own. */
export class GameConnection extends Context.Service<GameConnection, { readonly rcon: Layer.Layer<Rcon, RconUnavailable> }>()("lamo/liveeval/GameConnection") {}

/** `effect` over a new connection: the one that polled may have been cut by Ctrl-C in the middle of a reply, so cleanup never trusts it. */
export const overNewConnection = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | RconUnavailable, Exclude<R, Rcon> | GameConnection> =>
	GameConnection.use(({ rcon }) => Effect.provide(effect, rcon));
