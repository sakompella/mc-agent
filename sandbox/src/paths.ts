import { sep } from "node:path";

/** Whether `path` is `dir` or lies below it. Both are absolute and normalised. */
export const isInside = (dir: string, path: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
