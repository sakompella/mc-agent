import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { teamAt } from "../src/team.ts";
import { simRuntime } from "./support.ts";

const ROSTER = [{ name: "ann" }, { name: "bob" }, { name: "cy" }];

let dir = "";

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "team-test-")));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A team directory as the runner makes it. */
const makeTeam = (rosterJson: string = JSON.stringify(ROSTER)): string => {
	writeFileSync(join(dir, "roster.json"), rosterJson);
	mkdirSync(join(dir, "shared"), { mode: 0o777, recursive: true });

	return dir;
};

describe("a team directory", () => {
	test("gives the player, roster and shared folder", () => {
		makeTeam();
		const team = teamAt(dir, "bob").unwrap();

		expect(team).toMatchObject({ player: "bob", roster: ROSTER, shared: join(dir, "shared") });
	});

	test("keeps a director outside the game on the roster, but no run plays as it", () => {
		const roster = [...ROSTER, { name: "director", outside: true as const }];

		makeTeam(JSON.stringify(roster));
		expect(teamAt(dir, "bob").unwrap().roster).toEqual(roster);
		expect(teamAt(dir, "director").isErr()).toBe(true);
	});

	test("is refused for a player off the roster, a bad roster, a missing part or a shared folder reached through a symlink", () => {
		makeTeam();
		expect(teamAt(dir, "dan").isErr()).toBe(true);
		expect(teamAt(dir, "").isErr()).toBe(true);
		expect(teamAt(`${dir}/missing`, "bob").isErr()).toBe(true);

		for (const roster of [{}, [{ name: "bad name!" }], [{ name: "bob", role: "build" }], [...ROSTER, ROSTER[0]]]) {
			writeFileSync(join(dir, "roster.json"), JSON.stringify(roster));
			expect(teamAt(dir, "bob").isErr()).toBe(true);
		}

		makeTeam();
		rmSync(join(dir, "shared"), { recursive: true });
		mkdirSync(join(dir, "elsewhere"));
		symlinkSync(join(dir, "elsewhere"), join(dir, "shared"));
		expect(teamAt(dir, "bob").isErr()).toBe(true);
	});
});

describe("a runtime with a team", () => {
	test("shows the team in the manifest and HARNESS.md, the director marked as speaking in chat", async () => {
		makeTeam(JSON.stringify([...ROSTER, { name: "director", outside: true }]));
		const t = await simRuntime({ team: teamAt(dir, "bob").unwrap() });

		try {
			const harness = readFileSync(join(t.runtime.layout.workspace, "docs", "HARNESS.md"), "utf8");

			expect(JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")).team).toEqual({ dir, roster: [...ROSTER, { name: "director", outside: true }] });
			expect(harness).toContain("The team: ann, bob (you), cy, director (outside the game: directs the team, and speaks in chat as <director>).");
			expect(harness).toContain("game's chat");
		} finally {
			await t.stop();
		}
	});
});
