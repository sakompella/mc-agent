import { join } from "node:path";

/** The repository root, from this file: agent-ts/src/player/ is three levels down. */
export const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
