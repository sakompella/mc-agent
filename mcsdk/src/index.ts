import { connectAs, type Mcsdk } from "./client.ts";
import { executionScope } from "./execution.ts";

export type * from "./types.ts";

export type { Log, LogFields, LogLevel, LogOutcome } from "./log.ts";

export type * from "./events.ts";

export type { AiJson, AiError, AiOutcome, GenerateArgs, DecisionArgs, Decision, ModelImage, ImageProblem } from "./ai.ts";

export type * from "./interact.ts";

export type { ReflexArgs, ReflexEnd, ReflexOutcome } from "./reflex.ts";

export type { ForkArgs } from "./mind.ts";

export type { Core, Mcsdk, Papercut } from "./client.ts";

/**
 * The whole SDK as one object. `mcsdk.core` is the plumbing. In the sandbox it talks to the broker at `/run/broker.sock` (or `MCSDK_BROKER`)
 * over one connection, which is this program's execution, or in the REPL over the connection of the evaluation the calling code came from.
 */
export const mcsdk: Mcsdk = connectAs(process.env.MCSDK_BROKER ?? "/run/broker.sock", () => executionScope.current());
