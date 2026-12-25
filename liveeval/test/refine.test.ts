import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Layer, Result } from "effect";
import { pinLibrary } from "../src/library.ts";
import { entryFile, parseEntry, readLibrary } from "../src/library-files.ts";
import { addHandWritten, harvest, initLibrary, refine, RefineModel } from "../src/refine.ts";
import { type Edit, fairnessFindings, judge, MAX_EDITS } from "../src/refine-judge.ts";
import { readRun } from "../src/refine-records.ts";
import { type SkillChecks, skillTypeErrors } from "../src/skill-checks.ts";
import { specOf } from "../src/run-spec.ts";

const git = (repo: string, ...args: string[]): string =>
	Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe" })
		.stdout.toString()
		.trim();

const place = (root: string, files: Record<string, string>): void => {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(root, dirname(path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
};

/** A logs directory with one scored player run `RUN`, as liveeval and the sandbox leave it, and a library repository beside it. */
const scratch = () => {
	const root = mkdtempSync(join(tmpdir(), "refine-"));
	const run = "20261121-120000-lamo_f-bench-T13-1-probe";
	const agentDir = `../../programming-runs/${run}`;

	place(root, {
		[`logs/runs/${run}/run.json`]: JSON.stringify({
			task: { id: "bench/T13", objective: "Make an iron sword." },
			trial: { run_id: run },
			spec: { play: { kind: "bench", template: "t13-w1" } },
			outcome: "scored",
			validity: { status: "ok" },
			verifier: { milestones: { stone_age: 120 }, deaths: 3, bench: { total: 0, samples: [[0, 0]] } },
			usage: { cost_usd: 1.5 },
			files: { agent_manifest: `${agentDir}/records/manifest.json`, conversation: `${agentDir}/records/conversation.txt` },
		}),
		[`logs/programming-runs/${run}/records/manifest.json`]: "{}",
		[`logs/programming-runs/${run}/records/conversation.txt`]:
			"[user] Objective: Make an iron sword.\n[call bash] bun run code/chop.ts\n[user] The run is over. I died to a zombie at night in a cave.",
		[`logs/programming-runs/${run}/records/papercut.jsonl`]: `${JSON.stringify({ report: { summary: "mine waits", expected: "no wait", happened: "1.5 s wait" } })}\n`,
		[`logs/programming-runs/${run}/records/workspace/code/chop.ts`]: "// chops a tree\n",
		[`logs/programming-runs/${run}/records/workspace/code/tsconfig.json`]: readFileSync(join(import.meta.dir, "..", "..", "sandbox", "code-template", "tsconfig.json"), "utf8"),
		[`logs/programming-runs/${run}/records/workspace/docs/README.md`]: "the SDK readme",
		[`logs/programming-runs/${run}/records/workspace/docs/plan.md`]: "my plan",
	});

	return { root, run, runDir: join(root, "logs", "runs", run), repo: join(root, "library") };
};

/** A model that answers each request with the next of `answers`, keeping the requests it got. */
const scripted = (answers: ReadonlyArray<unknown>) => {
	const asked: string[] = [];
	let next = 0;

	const layer = Layer.succeed(
		RefineModel,
		RefineModel.of({
			name: "fake",
			ask: (_system, user) =>
				Effect.sync(() => {
					asked.push(user);

					return `Here are the edits:\n\`\`\`json\n${JSON.stringify(answers[next++])}\n\`\`\``;
				}),
		}),
	);

	return { asked, layer };
};

const learning = (run: string, path = "learnings/night-caves.md", op: Edit["op"] = "add"): Edit => ({
	op,
	path,
	description: "Stay out of dark caves at night without armor",
	content: "Dark caves at night spawn zombies; light the way or wait for day.",
	evidence: [{ run, what: "died to a zombie in a dark cave at night" }],
	reason: "deaths",
});

const SKILL = 'import { mcsdk } from "mcsdk";\n\nawait mcsdk.core.takeControl();\nconsole.log(JSON.stringify(await mcsdk.core.state()));\n';

const PASSES: SkillChecks = { typeErrors: () => "", simFailures: () => "" };

test("a refine commits the accepted edits with the index and a log line, names the run, and gives the model the run's records and the library", async () => {
	const t = scratch();

	try {
		await Effect.runPromise(initLibrary(t.repo));
		const first = git(t.repo, "rev-parse", "HEAD");

		const model = scripted([
			{
				edits: [
					learning(t.run),
					{
						op: "add",
						path: "skills/print-state.ts",
						description: "Prints the state",
						run: "bun run /library/skills/print-state.ts",
						prints: "the state as JSON",
						content: SKILL,
						evidence: [{ run: t.run, what: "ran it often" }],
						reason: "orientation",
					},
					{ op: "add", path: "skills/no-header.ts", description: "Prints the state", content: SKILL, evidence: [{ run: t.run, what: "ran it" }], reason: "x" },
					{ ...learning(t.run, "learnings/spawn.md"), content: "The spawn is at 120, 64, -30." },
					{ ...learning(t.run, "learnings/other.md"), evidence: [{ run: "some-other-run", what: "x" }] },
					{ ...learning(t.run, "notes/x.md") },
					{ ...learning(t.run, "learnings/missing.md", "update") },
				],
			},
		]);

		const refined = await Effect.runPromise(refine(t.repo, [t.runDir], PASSES).pipe(Effect.provide(model.layer)));
		const refused = refined.verdicts.filter((verdict) => verdict.refused !== null).map((verdict) => verdict.edit.path);

		expect(refused).toEqual(["skills/no-header.ts", "learnings/spawn.md", "learnings/other.md", "notes/x.md", "learnings/missing.md"]);
		expect(refined.commit).toBe(git(t.repo, "rev-parse", "HEAD"));
		expect(git(t.repo, "rev-parse", "HEAD~1")).toBe(first);
		expect(git(t.repo, "log", "-1", "--format=%s")).toBe(`refine: ${t.run} (2 accepted, 5 refused)`);
		expect(git(t.repo, "status", "--porcelain")).toBe("");

		const note = parseEntry("learnings/night-caves.md", readFileSync(join(t.repo, "learnings", "night-caves.md"), "utf8"));

		expect(note.description).toBe("Stay out of dark caves at night without armor");
		expect(note.evidence).toEqual([{ run: t.run, what: "died to a zombie in a dark cave at night" }]);
		expect(readFileSync(join(t.repo, "skills", "print-state.ts"), "utf8").endsWith(SKILL)).toBe(true);
		expect(readFileSync(join(t.repo, "README.md"), "utf8")).toContain("  - run: `bun run /library/skills/print-state.ts`\n  - prints: the state as JSON");
		expect(readFileSync(join(t.repo, "README.md"), "utf8")).toContain(`\`learnings/night-caves.md\`: Stay out of dark caves at night without armor (from ${t.run})`);
		expect(existsSync(join(t.repo, "learnings", "spawn.md"))).toBe(false);

		const log = JSON.parse(readFileSync(join(t.repo, "refine", "history.jsonl"), "utf8").trim());

		expect(log.runs).toEqual([t.run]);
		expect(log.parent).toBe(first);
		expect(log.edits.map((edit: { path: string }) => edit.path)).toEqual(["learnings/night-caves.md", "skills/print-state.ts"]);

		const [request = ""] = model.asked;

		for (const part of ["I died to a zombie", "mine waits", "/work/code/chop.ts", "/work/docs/plan.md", "a bench world that later runs replay", '"stone_age":120']) expect(request).toContain(part);

		for (const part of ["--- /work/code/tsconfig.json", "--- /work/docs/README.md", '"samples"']) expect(request).not.toContain(part);
	} finally {
		rmSync(t.root, { recursive: true, force: true });
	}
});

test("an update keeps the file's earlier evidence, a retire keeps the file marked with why and lists it after the current ones, and a dry run leaves the library as it was", async () => {
	const t = scratch();

	try {
		await Effect.runPromise(initLibrary(t.repo));

		const model = scripted([
			{ edits: [learning(t.run)] },
			{ edits: [{ ...learning(t.run, "learnings/night-caves.md", "update"), evidence: [{ run: t.run, what: "died again" }] }] },
			{
				edits: [
					{ op: "retire", path: "learnings/night-caves.md", retired: "superseded by learnings/shelter.md", evidence: [{ run: t.run, what: "sheltering worked" }], reason: "overtaken" },
					learning(t.run, "learnings/shelter.md"),
				],
			},
			{ edits: [{ op: "retire", path: "learnings/night-caves.md", retired: "again", evidence: [{ run: t.run, what: "x" }], reason: "x" }, learning(t.run, "learnings/dry.md")] },
		]);

		const once = (dryRun = false) => Effect.runPromise(refine(t.repo, [t.runDir], { dryRun, ...PASSES }).pipe(Effect.provide(model.layer)));
		const caves = () => parseEntry("learnings/night-caves.md", readFileSync(join(t.repo, "learnings", "night-caves.md"), "utf8"));

		await once();
		await once();
		expect(caves().evidence.map((each) => each.what)).toEqual(["died to a zombie in a dark cave at night", "died again"]);
		await once();
		expect(caves().retired).toBe(`superseded by learnings/shelter.md (${t.run})`);
		expect(caves().body).toContain("Dark caves at night");
		const index = readFileSync(join(t.repo, "README.md"), "utf8");

		expect(index.indexOf("`learnings/shelter.md`")).toBeLessThan(index.indexOf("## Retired"));
		expect(index.indexOf("`learnings/night-caves.md`")).toBeGreaterThan(index.indexOf("## Retired"));
		const head = git(t.repo, "rev-parse", "HEAD");
		const dry = await once(true);

		expect(dry.commit).toBeNull();
		expect(dry.verdicts.map((verdict) => verdict.refused)).toEqual(["the file is already retired", null]);
		expect(git(t.repo, "rev-parse", "HEAD")).toBe(head);
		expect(existsSync(join(t.repo, "learnings", "dry.md"))).toBe(false);
	} finally {
		rmSync(t.root, { recursive: true, force: true });
	}
});

test("harvest keeps what each player left in /work/skills and /work/notes, and a team's /team/tools, /team/notes and homes, as candidates under their run; a later run's files of the same names delete nothing; runs get none of it", async () => {
	const t = scratch();

	try {
		await Effect.runPromise(initLibrary(t.repo));
		place(join(t.root, "logs", "programming-runs", t.run, "records", "workspace"), {
			"skills/Chop Trees.ts": `// Chops the tree in front until no log is left.\n${SKILL}`,
			"notes/drowning.md": "Drowned at 4:10 walking into a lake; check for water before each step.\n",
		});
		const team = join(t.root, "logs", "runs", "team-run");

		place(team, {
			"team.json": JSON.stringify({ players: [{ run_id: t.run }] }),
			"shared/tools/scan.ts": `/** Scans for ore. */\n${SKILL}`,
			"shared/notes/plan.md": "Ivy mines, Wren chops.\n",
			"shared/home/Ivy/notes.md": "my own notes\n",
		});
		const harvested = await Effect.runPromise(harvest(t.repo, [team], PASSES));

		expect(harvested.kept.map((kept) => [kept.path, kept.typeErrors])).toEqual([
			[`candidates/${t.run}/skills/Chop Trees.ts`, ""],
			[`candidates/${t.run}/notes/drowning.md`, null],
			["candidates/team-run/team/tools/scan.ts", ""],
			["candidates/team-run/team/notes/plan.md", null],
			["candidates/team-run/team/home/Ivy/notes.md", null],
		]);
		expect(readFileSync(join(t.repo, "candidates", t.run, "notes", "drowning.md"), "utf8")).toContain("Drowned at 4:10");
		expect(readLibrary(t.repo)).toEqual([]);
		expect(git(t.repo, "log", "-1", "--format=%s")).toBe("harvest: team-run (5 candidates)");

		const later = "20261122-later-run";

		place(join(t.root, "logs", "runs", later), { "run.json": readFileSync(join(t.root, "logs", "runs", t.run, "run.json"), "utf8").replaceAll(t.run, later) });
		place(join(t.root, "logs", "programming-runs", later, "records"), { "manifest.json": "{}", "conversation.txt": "" });
		place(join(t.root, "logs", "programming-runs", later, "records", "workspace", "notes"), { "drowning.md": "a later run's note\n" });
		await Effect.runPromise(harvest(t.repo, [join(t.root, "logs", "runs", later)], PASSES));

		expect(readFileSync(join(t.repo, "candidates", t.run, "notes", "drowning.md"), "utf8")).toContain("Drowned at 4:10");
		expect(readFileSync(join(t.repo, "candidates", later, "notes", "drowning.md"), "utf8")).toBe("a later run's note\n");

		const model = scripted([{ edits: [] }]);
		const refined = await Effect.runPromise(refine(t.repo, [team], PASSES).pipe(Effect.provide(model.layer)));

		expect(refined.kept).toHaveLength(5);
		expect(model.asked[0]).toContain("--- /work/notes/drowning.md");
		expect(git(t.repo, "log", "-1", "--format=%s")).toBe("refine: team-run (0 accepted, 0 refused, 5 candidates kept)");
	} finally {
		rmSync(t.root, { recursive: true, force: true });
	}
});

test("a run of a model with no price, its cost unknown, is read with the cost unknown and kept", async () => {
	const t = scratch();

	try {
		await Effect.runPromise(initLibrary(t.repo));
		const runFile = join(t.runDir, "run.json");

		writeFileSync(runFile, JSON.stringify({ ...JSON.parse(readFileSync(runFile, "utf8")), usage: { cost_usd: null } }));
		place(join(t.root, "logs", "programming-runs", t.run, "records", "workspace", "notes"), { "drowning.md": "check for water before each step\n" });
		const model = scripted([{ edits: [] }]);
		const refined = await Effect.runPromise(refine(t.repo, [t.runDir], PASSES).pipe(Effect.provide(model.layer)));

		expect(readRun(t.runDir).players[0]?.outcome.usage).toEqual({ cost_usd: null });
		expect(refined.kept.map((kept) => kept.path)).toEqual([`candidates/${t.run}/notes/drowning.md`]);
	} finally {
		rmSync(t.root, { recursive: true, force: true });
	}
});

test("a model answer without edits fails the refine, leaves the library as it was and lets the next one have it", async () => {
	const t = scratch();

	try {
		await Effect.runPromise(initLibrary(t.repo));
		const head = git(t.repo, "rev-parse", "HEAD");
		const exit = await Effect.runPromiseExit(refine(t.repo, [t.runDir], PASSES).pipe(Effect.provide(scripted([{ notEdits: true }]).layer)));

		expect(exit._tag).toBe("Failure");
		expect(git(t.repo, "rev-parse", "HEAD")).toBe(head);
		expect((await Effect.runPromise(harvest(t.repo, [t.runDir], PASSES).pipe(Effect.timeout("2 seconds")))).runs).toEqual([t.run]);
	} finally {
		rmSync(t.root, { recursive: true, force: true });
	}
});

test("the judge refuses edits past the limit, oversized files, and skills that do not type-check or are broken in the simulator", () => {
	const runs = new Set(["r"]);
	const many = Array.from({ length: MAX_EDITS + 2 }, (_, index) => learning("r", `learnings/n${index}.md`));
	const verdicts = judge(many, [], runs, PASSES);

	expect(verdicts.filter((verdict) => verdict.refused === null)).toHaveLength(MAX_EDITS);
	expect(verdicts.slice(MAX_EDITS).every((verdict) => verdict.refused?.startsWith("more than") === true)).toBe(true);

	const [long] = judge([{ ...learning("r"), content: "line\n".repeat(60) }], [], runs, PASSES);

	expect(long?.refused).toContain("over 40 lines");

	const skill: Edit = {
		op: "add",
		path: "skills/bad.ts",
		description: "bad",
		run: "bun run /library/skills/bad.ts",
		prints: "nothing",
		content: "const x: number = 'a';",
		evidence: [{ run: "r", what: "x" }],
		reason: "x",
	};

	const [bad] = judge([skill], [], runs, { ...PASSES, typeErrors: () => "skill.ts(1,7): error TS2322" });

	expect(bad?.refused).toContain("does not type-check");

	const [broken] = judge([skill], [], runs, { ...PASSES, simFailures: () => "did not exit within 150 s" });

	expect(broken?.refused).toBe("broken in the game simulator: did not exit within 150 s");
});

test("the judge type-checks a skill beside the library's other skills and those of the edits accepted before it, and refuses an update that breaks a skill importing it", () => {
	const lib = parseEntry("skills/lib.ts", "export const twice = (n: number): number => n * 2;\n");

	const skill = (path: string, content: string): Edit => ({
		op: "add",
		path,
		description: "d",
		run: `bun run /library/${path}`,
		prints: "p",
		content,
		evidence: [{ run: "r", what: "x" }],
		reason: "x",
	});

	const verdicts = judge(
		[
			skill("skills/half.ts", "export const half = (n: number): number => n / 2;\n"),
			skill("skills/use.ts", 'import { twice } from "./lib";\nimport { half } from "./half.ts";\n\nconsole.log(half(twice(2)));\n'),
		],
		[lib],
		new Set(["r"]),
		{ simFailures: () => "" },
	);

	expect(verdicts.map((verdict) => verdict.refused)).toEqual([null, null]);

	const use = parseEntry("skills/use.ts", 'import { twice } from "./lib";\n\nconsole.log(twice(2));\n');
	const update = (content: string) => judge([{ ...skill("skills/lib.ts", content), op: "update" }], [lib, use], new Set(["r"]), { simFailures: () => "" })[0]?.refused;

	expect(update("export const thrice = (n: number): number => n * 3;\n")).toContain("skills/use.ts");
	expect(update("export const twice = (n: number): number => n + n;\n")).toBeNull();
});

test("the fairness lint refuses server access, seeds, the debug screen, bench world names and coordinates, lets general play advice through, and reads numbers as coordinates only in prose", () => {
	for (const text of ["use rcon", "run /give @p iron_sword", "the world seed", "press F3", "server telemetry shows", "on t13-w2 the trees", "go to 120 64 -30", "x=250"])
		expect([text, fairnessFindings(text).length > 0]).toEqual([text, true]);

	for (const text of ["Craft a wooden pickaxe before mining stone: bot.craft('wooden_pickaxe').", "Dig down in a staircase, never straight down.", "Sleep at night or light the area."])
		expect(fairnessFindings(text)).toEqual([]);

	expect(fairnessFindings("a skill", "for (const pitch of [0, 15, 30, -15, -30]) {}")).toEqual([]);
	expect(fairnessFindings("a skill", "await core.say('/tp @s 0 64 0');")).toEqual(["names a server command"]);
});

test("a skill that uses the SDK type-checks, and one with a type error does not, against this checkout's SDK and against a run's recorded SDK and library bundle", () => {
	expect(skillTypeErrors(SKILL)).toBe("");
	expect(skillTypeErrors(`${SKILL}const wrong: number = "a";\n`)).toContain("TS2322");

	const records = mkdtempSync(join(tmpdir(), "refine-sdk-"));

	try {
		const sdk = join(import.meta.dir, "..", "..", "mcsdk");

		Bun.spawnSync(["cp", "-r", join(sdk, "src"), join(records, "src")]);
		Bun.spawnSync(["ln", "-s", join(sdk, "node_modules"), join(records, "bundle")]);
		const recorded = { entry: join(records, "src", "index.ts"), libraries: join(records, "bundle") };

		expect(skillTypeErrors(SKILL, { path: "skill.ts", beside: [] }, recorded)).toBe("");
		expect(skillTypeErrors(SKILL.replace("takeControl", "takeKontrol"), { path: "skill.ts", beside: [] }, recorded)).toContain("takeKontrol");
	} finally {
		rmSync(records, { recursive: true, force: true });
	}
});

test("a harvested skill that imports another skill its run left type-checks beside it", async () => {
	const t = scratch();

	try {
		await Effect.runPromise(initLibrary(t.repo));
		place(join(t.root, "logs", "programming-runs", t.run, "records", "workspace", "skills"), {
			"lib.ts": `${SKILL}export const twice = (n: number): number => n * 2;\n`,
			"use.ts": 'import { twice } from "./lib";\n\nconsole.log(twice(2));\n',
		});
		const harvested = await Effect.runPromise(harvest(t.repo, [t.runDir]));

		expect(harvested.kept.map((kept) => [kept.from, kept.typeErrors])).toEqual([
			["/work/skills/lib.ts", ""],
			["/work/skills/use.ts", ""],
		]);
	} finally {
		rmSync(t.root, { recursive: true, force: true });
	}
});

test("library files read back to the header and body they were written from", () => {
	const evidence = [
		{ run: "r1", what: "w1" },
		{ run: "r2", what: "w2" },
	];

	const note = { path: "learnings/a.md", description: "d", source: "refine", run: null, prints: null, retired: "superseded by learnings/b.md (r3)", evidence, body: "body\n" } as const;
	const skill = { path: "skills/a.ts", description: "d", source: "hand-written", run: "bun run /library/skills/a.ts N", prints: "a line per step", retired: null, evidence: [], body: SKILL } as const;

	expect(parseEntry(note.path, entryFile(note))).toEqual(note);
	expect(parseEntry(skill.path, entryFile(skill))).toEqual(skill);
	expect(entryFile(skill).startsWith("// description: d\n// run: bun run /library/skills/a.ts N\n// prints: a line per step\n// source: hand-written\n")).toBe(true);
});

test("a hand-written file is added without evidence, marked in the index, and the refine step may not change it", async () => {
	const t = scratch();

	try {
		await Effect.runPromise(initLibrary(t.repo));

		const seed: Edit = {
			op: "add",
			path: "skills/status.ts",
			description: "Prints the state",
			run: "bun run /library/skills/status.ts",
			prints: "the state as JSON",
			content: SKILL,
			evidence: [],
			reason: "seed",
		};

		await Effect.runPromise(addHandWritten(t.repo, seed, PASSES));
		expect(git(t.repo, "log", "-1", "--format=%s")).toBe("add (hand-written): skills/status.ts");
		expect(readFileSync(join(t.repo, "README.md"), "utf8")).toContain("`skills/status.ts`: Prints the state (hand-written)");

		const { run: _run, ...noRun } = seed;
		const exit = await Effect.runPromiseExit(addHandWritten(t.repo, { ...noRun, path: "skills/bad.ts" }, PASSES));

		expect(exit._tag).toBe("Failure");

		const model = scripted([{ edits: [{ ...seed, op: "retire", retired: "wrong: x", evidence: [{ run: t.run, what: "x" }] }] }]);
		const refined = await Effect.runPromise(refine(t.repo, [t.runDir], PASSES).pipe(Effect.provide(model.layer)));

		expect(refined.verdicts[0]?.refused).toBe("the file is hand-written; only a person changes it");
		expect(existsSync(join(t.repo, "skills", "status.ts"))).toBe(true);
	} finally {
		rmSync(t.root, { recursive: true, force: true });
	}
});

test("a team run's records are every player's, the chat log and the shared folder", () => {
	const t = scratch();

	try {
		const team = join(t.root, "logs", "runs", "team-run");

		place(team, {
			"team.json": JSON.stringify({ score: { done: false }, players: [{ run_id: t.run }, { run_id: "gone" }] }),
			"chat.jsonl": `${JSON.stringify({ time: "2026-11-22T01:00:00Z", from: "Ivy", text: "I take the trees" })}\n`,
			"shared/plans/split.md": "Ivy: trees",
		});
		const read = readRun(team);

		expect(read.players.map((player) => player.run)).toEqual([t.run]);
		expect(read.team?.chat).toBe("2026-11-22T01:00:00Z Ivy: I take the trees");
		expect(read.team?.shared).toEqual([{ path: "plans/split.md", text: "Ivy: trees" }]);
	} finally {
		rmSync(t.root, { recursive: true, force: true });
	}
});

test("a spec's library repository is relative to the spec, and the run pins its ref to the commit it names", async () => {
	const t = scratch();

	try {
		await Effect.runPromise(initLibrary(t.repo));
		const file = join(t.root, "spec.json");

		const spec = Result.getOrThrow(
			specOf({ play: { kind: "free", objective: "x" }, agent: { ai_config: { aliases: { main: { route: "anthropic", model: "m" } } }, library: { repo: "library" } } }, file),
		);

		expect(spec.agent.library).toEqual({ repo: t.repo, ref: "HEAD", refine: false });
		expect(Result.getOrThrow(pinLibrary(spec, file)).agent.library?.ref).toBe(git(t.repo, "rev-parse", "HEAD"));
		expect(Result.isFailure(pinLibrary({ ...spec, agent: { ...spec.agent, library: { repo: t.repo, ref: "nope", refine: false } } }, file))).toBe(true);
	} finally {
		rmSync(t.root, { recursive: true, force: true });
	}
});
