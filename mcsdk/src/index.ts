import { connect, type Mcsdk } from "./client.ts";

export type * from "./types.ts";

export type * from "./events.ts";

export type { AiJson, AiError, AiOutcome, GenerateArgs, DecisionArgs, Decision } from "./ai.ts";

export type * from "./interact.ts";

export type { Core, Mcsdk } from "./client.ts";

/** The whole SDK as one object. `mcsdk.core` is the plumbing. In the sandbox it talks to the broker at `/run/broker.sock` (or `MCSDK_BROKER`) as the execution the launcher named in `MCSDK_TOKEN`. */
export const mcsdk: Mcsdk = connect(process.env.MCSDK_BROKER ?? "/run/broker.sock", process.env.MCSDK_TOKEN ?? "");
