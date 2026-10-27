import { pythonStrip } from "./python-text.ts";

/** The lines of JSON-lines text that hold something, split at `\n` and blank by Python's `str.strip`. What a line that is not a record means is the reader's to say. */
export const contentLines = (text: string): ReadonlyArray<string> => text.split("\n").filter((line) => pythonStrip(line) !== "");
