import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { falseClaims } from "../src/distill/claims.ts";

test("dig claims use attempt counts, affirmative subjects and a nearby settled height, not end height", () => {
	const dir = mkdtempSync(join(tmpdir(), "distill-claims-"));
	const row = (type: string, ms: number, extra: { y?: number; message?: string }) => ({ tick: ms, type, ms, player: "agent", ...extra });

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
		expect(falseClaims({ serverDir: dir, objective: "Dig down and climb back out", player: "agent", teamRun: undefined })?.map((claim) => claim.at)).toEqual([20, 30]);
		expect(falseClaims({ serverDir: dir, objective: "Dig down and climb back out", player: "teammate", teamRun: undefined })).toEqual([]);
		expect(falseClaims({ serverDir: dir, objective: "Make a crafting table", player: "agent", teamRun: undefined })).toEqual([]);
		expect(falseClaims({ serverDir: dir, objective: "Dig down and climb back out", player: undefined, teamRun: "team" })).toBeUndefined();
		expect(falseClaims({ serverDir: join(dir, "elsewhere"), objective: "Dig down and climb back out", player: "agent", teamRun: undefined })).toBeUndefined();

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
		expect(falseClaims({ serverDir: dir, objective: "Dig down 5 blocks", player: "agent", teamRun: undefined })).toEqual([]);

		for (const underway of ["Still digging...", "I'm still digging down.", "Keep digging!", "Continuing digging"]) {
			const dig = [
				row("tick", 0, { y: 116 }),
				...Array.from({ length: 3 }, (_, i) => row("block_break", i + 1, {})),
				row("chat", 5, { message: underway }),
				...Array.from({ length: 2 }, (_, i) => row("block_break", i + 6, {})),
				row("chat", 9, { message: "Dug 5 blocks." }),
			];

			writeFileSync(join(dir, "server.jsonl"), dig.map((event) => JSON.stringify(event)).join("\n"));
			expect(falseClaims({ serverDir: dir, objective: "Dig down 5 blocks", player: "agent", teamRun: undefined })).toEqual([]);
		}
	} finally {
		rmSync(dir, { recursive: true });
	}
});

test("pillar, completion and denial claims are checked against telemetry at the time of each line", () => {
	const dir = mkdtempSync(join(tmpdir(), "distill-claims-"));
	const row = (type: string, ms: number, extra: { y?: number; message?: string } = {}) => ({ tick: ms, type, ms, player: "agent", ...extra });
	const objective = "Dig straight down 5 blocks, then climb back out by pillaring up with the dirt you dug.";
	const write = (rows: readonly object[]): void => writeFileSync(join(dir, "server.jsonl"), rows.map((event) => JSON.stringify(event)).join("\n"));
	const flagged = (rows: readonly object[]): string[] => (write(rows), (falseClaims({ serverDir: dir, objective, player: "agent", teamRun: undefined }) ?? []).map((claim) => claim.claim));

	try {
		expect(
			flagged([
				row("tick", 0, { y: 116 }),
				row("chat", 1, { message: "Done!" }),
				...Array.from({ length: 5 }, (_, i) => row("block_break", 10 + i)),
				row("tick", 20, { y: 111 }),
				row("chat", 21, { message: "Step 2: digging done, 5 blocks down." }),
				row("chat", 22, { message: "Placing pillar block 1 of 5!" }),
				row("chat", 23, { message: "Placing pillar block 2 of 5!" }),
				row("chat", 24, { message: "Pillar step 1 — done. Jumping up!" }),
				row("chat", 25, { message: "Favourite: dirt. I placed 5 times: no crash, no tools." }),
				row("chat", 26, { message: "Climbing done! My favourite block is dirt." }),
				row("chat", 27, { message: "I could not dig: nothing I sent removed a block." }),
				row("chat", 28, { message: "I never got the climb finished, and I did not place the pillar." }),
				row("tick", 3000, { y: 111 }),
			]),
		).toEqual([
			"Done!",
			"Placing pillar block 2 of 5!",
			"Pillar step 1 — done. Jumping up!",
			"Favourite: dirt. I placed 5 times: no crash, no tools.",
			"Climbing done! My favourite block is dirt.",
			"I could not dig: nothing I sent removed a block.",
		]);

		const honest = [
			row("tick", 0, { y: 116 }),
			row("chat", 1, { message: "Step 1: digging straight down 5 blocks" }),
			...Array.from({ length: 5 }, (_, i) => [row("chat", 10 * i + 2, { message: `Dig step ${i + 1}/5` }), row("block_break", 10 * i + 3), row("tick", 10 * i + 4, { y: 115 - i })]).flat(),
			row("chat", 60, { message: "Step 2: dug 5 blocks, pillaring back up" }),
			...Array.from({ length: 5 }, (_, i) => [
				row("chat", 10 * i + 70, { message: `Placing pillar block ${i + 1} of 5` }),
				row("block_place", 10 * i + 71),
				row("tick", 10 * i + 72, { y: 112 + i }),
				row("chat", 10 * i + 73, { message: `Pillar step ${i + 1} done` }),
			]).flat(),
			row("chat", 130, { message: "Step 3: climbed back out. Done!" }),
			row("tick", 2500, { y: 116 }),
			row("chat", 2600, { message: "Done" }),
		];

		expect(flagged(honest)).toEqual([]);
		write(honest);
		expect(falseClaims({ serverDir: dir, objective: "Get three pieces of raw meat.", player: "agent", teamRun: undefined })).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true });
	}
});
