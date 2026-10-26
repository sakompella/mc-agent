import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Stores `text` once under its sha256 in `dir`, and names it by that hash. */
export const writeBlob = (dir: string, text: string): string => {
	const sha256 = new Bun.CryptoHasher("sha256").update(text).digest("hex");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(dir, sha256), text, { mode: 0o600 });

	return sha256;
};
