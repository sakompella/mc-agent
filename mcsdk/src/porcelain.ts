import type { Mcsdk } from "./public.ts";

/** What `mcsdk` exposes of the SDK: all of it. A run whose spec has `agent.porcelain` off mounts a copy of this file that leaves out `bot`. */
export const exposed = (sdk: Mcsdk): Mcsdk => sdk;
