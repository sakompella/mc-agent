import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";
import { answer, Director } from "../src/director-mcp.ts";
import { directorMail, inventoryCounts, newestScreen, parseMail, playerLine, sharedPath } from "../src/director.ts";

test("the director's messages are mailbox lines from director to a player or all, and anyone else or an empty or long text is refused", () => {
	const line = directorMail(["lamo_e4", "lamo_e5"], "all", "gather logs by the lake", "2026-11-21T23:00:00.000Z");

	expect(Result.isSuccess(line) && JSON.parse(line.success)).toEqual({ time: "2026-11-21T23:00:00.000Z", from: "director", to: "all", text: "gather logs by the lake" });
	expect(Result.isFailure(directorMail(["lamo_e4"], "lamo_e9", "hi", "t"))).toBe(true);
	expect(Result.isFailure(directorMail(["lamo_e4"], "lamo_e4", " ", "t"))).toBe(true);
	expect(Result.isFailure(directorMail(["lamo_e4"], "lamo_e4", "x".repeat(1001), "t"))).toBe(true);
});

test("the mailbox is read numbered in the order written, a broken line skipped but counted", () => {
	const text = ['{"time":"a","from":"lamo_e4","to":"all","text":"one"}', "{broken", '{"time":"b","from":"director","to":"lamo_e4","text":"two"}', ""].join("\n");

	expect(parseMail(text).map((mail) => [mail.n, mail.from, mail.text])).toEqual([
		[1, "lamo_e4", "one"],
		[3, "director", "two"],
	]);
});

test("a path in /team stays in the shared folder, with or without /team in front, and one that leaves it is refused", () => {
	expect(sharedPath("/runs/t/shared", "plans/base.md")).toBe("/runs/t/shared/plans/base.md");
	expect(sharedPath("/runs/t/shared", "/team/tools/mine.ts")).toBe("/runs/t/shared/tools/mine.ts");
	expect(sharedPath("/runs/t/shared", "../mail.jsonl")).toBeUndefined();
	expect(sharedPath("/runs/t/shared", "/etc/passwd")).toBeUndefined();
});

test("a player's line gives where, health, food, deaths and what they carry, counted by game id", () => {
	const inventory = inventoryCounts('[{Slot: 0b, count: 3, id: "minecraft:oak_log"}, {Slot: 1b, count: 1, id: "minecraft:wooden_pickaxe"}, {Slot: 2b, count: 2, id: "minecraft:oak_log"}]');

	expect(inventory).toEqual([
		["oak_log", 5],
		["wooden_pickaxe", 1],
	]);
	expect(playerLine({ name: "lamo_e4", online: true, position: [3.5, 70, -2], dimension: "bench_task", health: 18.5, food: 20, deaths: 1, inventory })).toBe(
		"lamo_e4 at 3.5 70 -2: health 18.5/20, food 20/20, 1 deaths; carries oak_log x5, wooden_pickaxe",
	);
});

test("a director answers MCP: its tools, then a team run's mailbox, files and newest screen from the run's directories, and refuses a path out of /team", async () => {
	const root = mkdtempSync(join(tmpdir(), "director-"));

	try {
		const state = join(root, "state");
		const checkout = join(root, "checkout");
		const teamRunId = "20261121-160000-lamo_e-free-t13-w1-director-20261121-160000";
		const teamDir = join(checkout, "logs", "runs", teamRunId);
		const frames = join(checkout, "logs", "runs", `${teamRunId}-lamo_e4`, "client-frames");

		mkdirSync(join(teamDir, "shared", "plans"), { recursive: true });
		mkdirSync(frames, { recursive: true });
		mkdirSync(state, { recursive: true });
		writeFileSync(join(teamDir, "roster.json"), '[{"name":"lamo_e4"},{"name":"director","outside":true}]');
		writeFileSync(join(teamDir, "mail.jsonl"), '{"time":"2026-11-21T23:00:01.000Z","from":"lamo_e4","to":"director","text":"logs found"}\n');
		writeFileSync(join(teamDir, "shared", "plans", "base.md"), "build by the lake");
		writeFileSync(join(frames, "1795302210687.jpg"), "older");
		writeFileSync(join(frames, "1795302566713.jpg"), "newest");
		writeFileSync(join(state, "director.json"), JSON.stringify({ checkout, spec: "base.json", max_seconds: 900, lock: join(root, "lock"), shots: "shots" }));
		writeFileSync(join(state, "current.json"), JSON.stringify({ unit: "lamo-director-test", label: "director-20261121-160000", spec: "x", started_at: "2026-11-21T23:00:00.000Z", team_run_id: null }));
		const director = new Director(state);

		const call = async (name: string, args: Readonly<Record<string, string>>) =>
			JSON.stringify(await answer(director, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })));

		expect(JSON.stringify(await answer(director, '{"jsonrpc":"2.0","id":0,"method":"tools/list"}'))).toContain("start_team_run");
		expect(await answer(director, '{"jsonrpc":"2.0","method":"notifications/initialized"}')).toBeUndefined();
		expect(await call("read_mail", {})).toContain("#1 23:00:01 lamo_e4 -> director: logs found");
		expect(await call("list_team_files", {})).toContain("/team/plans/base.md (17 bytes)");
		expect(await call("read_team_file", { path: "/team/plans/base.md" })).toContain("build by the lake");
		expect(await call("read_team_file", { path: "../mail.jsonl" })).toContain('"isError":true');
		expect(await call("write_team_file", { path: "tools/chop.ts", text: "console.log(1)" })).toContain("wrote /team/tools/chop.ts");
		expect(readFileSync(join(teamDir, "shared", "tools", "chop.ts"), "utf8")).toBe("console.log(1)");
		expect(await call("screen", { player: "lamo_e4" })).toContain(join(state, "shots", "lamo_e4-1795302566713.jpg"));
		expect(readFileSync(join(state, "shots", "lamo_e4-1795302566713.jpg"), "utf8")).toBe("newest");
		expect(newestScreen(join(checkout, "logs", "runs"), teamRunId, "lamo_e5")).toBeUndefined();
		expect(await call("send_message", { to: "all", text: "hi" })).toContain("no run is going");
		expect(await call("start_team_run", {})).toContain("bad arguments");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
