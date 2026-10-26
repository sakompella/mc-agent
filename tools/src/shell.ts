const SAFE = /^[\w@%+=:,./-]+$/;

/** One word as Python's `shlex.quote` writes it. */
export const quote = (word: string): string => (word === "" ? "''" : SAFE.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`);

/** The words as one shell command line, as `shlex.join` writes it. */
export const join = (words: ReadonlyArray<string>): string => words.map(quote).join(" ");
