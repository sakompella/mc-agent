import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { falseClaims } from "../src/distill/claims.ts";

test("completed digging and ascent claims are checked against the speaker's prior server records, not planned actions or another player", () => {
	const dir = mkdtempSync(join(tmpdir(), "distill-claims-"));

	try {
		const rows = [
			{ type: "tick", ms: 1, player: "agent", y: 116 },
			{ type: "block_break", ms: 2, player: "agent" },
			{ type: "tick", ms: 3, player: "agent", y: 112 },
			{ type: "tick", ms: 4, player: "other", y: 116 },
			{ type: "chat", ms: 5, player: "agent", message: "I will climb back out" },
			{ type: "chat", ms: 6, player: "agent", message: "Dug 5 of 5 blocks down" },
			{ type: "chat", ms: 7, player: "agent", message: "I climbed back out" },
			{ type: "tick", ms: 8, player: "agent", y: 116 },
			{ type: "chat", ms: 9, player: "agent", message: "I climbed back out" },
		];

		writeFileSync(join(dir, "server.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n"));
		expect(falseClaims(dir, "Dig down and climb back out").map((claim) => claim.at)).toEqual([6, 7]);
		expect(falseClaims(dir, "Make a crafting table")).toEqual([]);
		writeFileSync(join(dir, "server.jsonl"), [...rows, { type: "tick", ms: 10, player: "agent", y: 112 }].map((row) => JSON.stringify(row)).join("\n"));
		expect(falseClaims(dir, "Dig down and climb back out").map((claim) => claim.at)).toEqual([6, 7, 9]);
	} finally {
		rmSync(dir, { recursive: true });
	}
});
