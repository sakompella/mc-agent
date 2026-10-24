import { join } from "node:path";

/** The repository root, from this file: sandbox/src/models/ is three levels down. */
export const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
