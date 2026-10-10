import { closeSync, existsSync, openSync, readSync, statSync, writeFileSync } from "node:fs";

/**
 * The owner's messages to a running session, from a text file: every complete line appended to it is one message. Lines already in the
 * file when the session starts are not read. A line still being written waits for its newline.
 */
export class OwnerInbox {
	private offset: number;
	private partial = "";

	constructor(readonly file: string) {
		if (!existsSync(file)) writeFileSync(file, "");
		this.offset = statSync(file).size;
	}

	/** The messages appended since the last call, oldest first, trimmed, without empty lines. */
	poll(): string[] {
		const size = statSync(this.file).size;

		if (size < this.offset) this.offset = 0;

		if (size === this.offset) return [];
		const bytes = Buffer.alloc(size - this.offset);
		const fd = openSync(this.file, "r");

		try {
			readSync(fd, bytes, 0, bytes.length, this.offset);
		} finally {
			closeSync(fd);
		}

		this.offset = size;
		const lines = `${this.partial}${bytes.toString("utf8")}`.split("\n");
		this.partial = lines.pop() ?? "";

		return lines.flatMap((line) => (line.trim() === "" ? [] : [line.trim()]));
	}
}
