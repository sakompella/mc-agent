import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { falseClaims } from "../src/distill/claims.ts";

test("dig claims use attempt counts, affirmative subjects and a nearby settled height, not end height", () => {
	const dir = mkdtempSync(join(tmpdir(), "distill-claims-"));
	const row = (type: string, ms: number, extra: { y?: number; message?: string }) => ({ type, ms, player: "agent", ...extra });

	try {
		const rows = [
			row("tick", 0, { y: 116 }),
			...Array.from({ length: 6 }, (_, i) => row("block_break", i + 1, {})),
			row("chat", 10, { message: "Starting over: digging straight down" }),
			row("block_break", 11, {}),
			row("chat", 12, { message: "Dug 1 of 5" }),
			row("block_break", 13, {}),
			row("chat", 14, { message: "Digging straight down, block 3 of 5..." }),
			row("chat", 20, { message: "Step 2: dug 5 of 5 blocks, still digging" }),
			row("chat", 21, { message: "I haven't climbed back out yet" }),
			row("chat", 22, { message: "once climbed back out" }),
			row("chat", 30, { message: "I climbed back out" }),
			row("tick", 2030, { y: 112 }),
			row("tick", 3000, { y: 116 }),
			row("chat", 3010, { message: "I've climbed back out" }),
			row("tick", 5010, { y: 116 }),
			row("tick", 20000, { y: 100 }),
			row("chat", 20010, { message: "Starting over: digging down" }),
			...Array.from({ length: 6 }, (_, i) => row("block_break", 20011 + i, {})),
			row("chat", 20020, { message: "Dug 5 of 5" }),
		];

		writeFileSync(join(dir, "server.jsonl"), rows.map((event) => JSON.stringify(event)).join("\n") + "\n{truncated");
		expect(falseClaims(dir, "Dig down and climb back out").map((claim) => claim.at)).toEqual([20, 30]);
		expect(falseClaims(dir, "Make a crafting table")).toEqual([]);

		const progress = [
			row("tick", 0, { y: 116 }),
			row("chat", 1, { message: "Starting over: digging 5 blocks" }),
			...Array.from({ length: 5 }, (_, i) => [
				row("chat", i * 10 + 2, { message: `Digging straight down, block ${i + 1} of 5...` }),
				row("block_break", i * 10 + 3, {}),
				row("block_break", i * 10 + 4, {}),
				row("chat", i * 10 + 5, { message: `Dug block ${i + 1} of 5.` }),
			]).flat(),
		];

		writeFileSync(join(dir, "server.jsonl"), progress.map((event) => JSON.stringify(event)).join("\n"));
		expect(falseClaims(dir, "Dig down 5 blocks")).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true });
	}
});
