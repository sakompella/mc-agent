import { connect } from "./client.ts";
import { programHello } from "./execution.ts";
import { exposed } from "./porcelain.ts";

export type * from "./public.ts";

/**
 * The whole SDK as one object. `mcsdk.core` is the plumbing. In the sandbox it talks to the broker at `/run/broker.sock` (or `MCSDK_BROKER`)
 * over one connection, which is this program's execution.
 */
export const mcsdk = exposed(connect(process.env.MCSDK_BROKER ?? "/run/broker.sock", programHello));
