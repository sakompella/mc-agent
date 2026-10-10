import { join } from "node:path";

/** The repository root, from this file: agent-ts/src/ is two levels down. */
export const REPO_ROOT = join(import.meta.dir, "..", "..");
