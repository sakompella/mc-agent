import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

/** The entries of a zip file (the game's client jar), read from its central directory; an entry's bytes are inflated when asked for. */
export const openZip = (path: string) => {
	const bytes = readFileSync(path);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let end = bytes.byteLength - 22;

	while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;

	if (end < 0) throw new Error(`${path}: not a zip file`);
	const entries = new Map<string, { readonly method: number; readonly size: number; readonly local: number }>();
	let at = view.getUint32(end + 16, true);

	for (let count = view.getUint16(end + 10, true); count > 0; count -= 1) {
		const nameLength = view.getUint16(at + 28, true);
		const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
		entries.set(name, { method: view.getUint16(at + 10, true), size: view.getUint32(at + 20, true), local: view.getUint32(at + 42, true) });
		at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
	}

	return (name: string): Uint8Array | undefined => {
		const entry = entries.get(name);

		if (entry === undefined) return undefined;
		const start = entry.local + 30 + view.getUint16(entry.local + 26, true) + view.getUint16(entry.local + 28, true);
		const data = bytes.subarray(start, start + entry.size);

		return entry.method === 0 ? data : inflateRawSync(data);
	};
};
