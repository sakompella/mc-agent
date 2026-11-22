import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "../../mcsdk/src/client.ts";
import { followMail, isFor, type MailLine, mailReader, teamAt } from "../src/team.ts";
import { simRun, simRuntime } from "./support.ts";

const ROSTER = [{ name: "ann" }, { name: "bob" }, { name: "cy" }];

const mail = (from: string, to: string, text: string): MailLine => ({ time: "2026-11-21T10:00:00.000Z", from, to, text });

const line = (value: MailLine): string => `${JSON.stringify(value)}\n`;

let dir = "";

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "team-test-")));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A team directory as the runner makes it. */
const makeTeam = (rosterJson: string = JSON.stringify(ROSTER)): string => {
	writeFileSync(join(dir, "roster.json"), rosterJson);
	writeFileSync(join(dir, "mail.jsonl"), "");
	mkdirSync(join(dir, "shared"), { mode: 0o777, recursive: true });

	return dir;
};

describe("who a mail line is for", () => {
	test("its addressee, and everyone but the sender when it is to all", () => {
		expect(isFor("bob", mail("ann", "bob", "hi"))).toBe(true);
		expect(isFor("cy", mail("ann", "bob", "hi"))).toBe(false);
		expect(isFor("bob", mail("ann", "all", "hi"))).toBe(true);
		expect(isFor("ann", mail("ann", "all", "hi"))).toBe(false);
	});
});

describe("the mailbox reader", () => {
	const reader = (player: string) => {
		const heard: MailLine[] = [];

		return { heard, ...mailReader(join(dir, "mail.jsonl"), player, (heard_) => heard.push(heard_)) };
	};

	test("hears the mailbox from its start, lines sent before it started too, and only lines for its player", () => {
		makeTeam();
		appendFileSync(join(dir, "mail.jsonl"), line(mail("ann", "bob", "before")));
		const bob = reader("bob");

		appendFileSync(join(dir, "mail.jsonl"), line(mail("ann", "bob", "one")) + line(mail("ann", "cy", "not mine")) + line(mail("cy", "all", "two")) + line(mail("bob", "all", "mine to everyone")));
		bob.poll();

		expect(bob.heard.map((heard) => heard.text)).toEqual(["before", "one", "two"]);
		bob.poll();
		expect(bob.heard).toHaveLength(3);
	});

	test("waits for the newline of a line still being written, and drops lines that are not mail", () => {
		makeTeam();
		const bob = reader("bob");
		const whole = line(mail("ann", "bob", "héllo wörld"));
		const cut = Buffer.byteLength(whole) - 9;

		appendFileSync(join(dir, "mail.jsonl"), "not json\n");
		appendFileSync(join(dir, "mail.jsonl"), '{"from":"ann"}\n');
		appendFileSync(join(dir, "mail.jsonl"), Buffer.from(whole).subarray(0, cut));
		bob.poll();
		expect(bob.heard).toEqual([]);

		appendFileSync(join(dir, "mail.jsonl"), Buffer.from(whole).subarray(cut));
		bob.poll();
		expect(bob.heard.map((heard) => heard.text)).toEqual(["héllo wörld"]);
	});

	test("reads a mailbox that shrank again from its start", () => {
		makeTeam();
		appendFileSync(join(dir, "mail.jsonl"), line(mail("ann", "bob", "long old line to make the file big")));
		const bob = reader("bob");

		writeFileSync(join(dir, "mail.jsonl"), "");
		appendFileSync(join(dir, "mail.jsonl"), line(mail("ann", "bob", "after")));
		bob.poll();
		expect(bob.heard.map((heard) => heard.text)).toEqual(["after"]);
	});

	test("follows on a timer until stopped", async () => {
		makeTeam();
		const heard: string[] = [];
		const stop = followMail(join(dir, "mail.jsonl"), "bob", (got) => heard.push(got.text));

		appendFileSync(join(dir, "mail.jsonl"), line(mail("ann", "bob", "timed")));
		await Bun.sleep(1200);
		stop();
		appendFileSync(join(dir, "mail.jsonl"), line(mail("ann", "bob", "after stop")));
		await Bun.sleep(700);

		expect(heard).toEqual(["timed"]);
	});
});

describe("a team directory", () => {
	test("gives the player, roster, mailbox and shared folder", () => {
		makeTeam();
		const team = teamAt(dir, "bob").unwrap();

		expect(team).toMatchObject({ player: "bob", roster: ROSTER, mail: join(dir, "mail.jsonl"), shared: join(dir, "shared") });
	});

	test("keeps a director outside the game on the roster, whom players may message, but no run plays as it", () => {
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
		rmSync(join(dir, "mail.jsonl"));
		expect(teamAt(dir, "bob").isErr()).toBe(true);

		makeTeam();
		rmSync(join(dir, "shared"), { recursive: true });
		mkdirSync(join(dir, "elsewhere"));
		symlinkSync(join(dir, "elsewhere"), join(dir, "shared"));
		expect(teamAt(dir, "bob").isErr()).toBe(true);
	});
});

describe("the broker's message request", () => {
	const posted: MailLine[] = [];

	const team = (player = "ann") => ({ player, roster: ROSTER, post: (posted_: MailLine) => posted.push(posted_) });

	beforeEach(() => void (posted.length = 0));

	test("posts a line stamped with the run's player, to a teammate or to all, and traces it", async () => {
		const run = await simRun(undefined, { team: team() });

		try {
			const sdk = connect(run.layout.socket);

			expect((await sdk.core.message("bob", "need wood")).unwrap()).toEqual({ sent: true, to: "bob" });
			expect((await sdk.core.message("all", "base at the river")).isOk()).toBe(true);

			expect(posted).toEqual([
				{ time: expect.any(String), from: "ann", to: "bob", text: "need wood" },
				{ time: expect.any(String), from: "ann", to: "all", text: "base at the river" },
			]);
			expect(run.lines().filter((traced) => traced.name === "message")).toMatchObject([{ status: "ok", attrs: { to: "bob", text: "need wood" } }, { status: "ok" }]);
		} finally {
			await run.stop();
		}
	});

	test("is refused for oneself, a name off the roster, blank or overlong text, and on a fork's socket, and posts nothing", async () => {
		const run = await simRun(undefined, { team: team() });

		try {
			const sdk = connect(run.layout.socket);

			expect(await sdk.core.message("ann", "hi me")).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "to" } });
			expect(await sdk.core.message("zed", "hi")).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "to" } });
			expect(await sdk.core.message("bob", " \n ")).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "text" } });
			expect(await sdk.core.message("bob", "x".repeat(1001))).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "text" } });
			expect(await connect(`${run.layout.socket}.fork`).core.message("bob", "from a fork")).toMatchObject({ status: "error", error: { kind: "NoControl" } });
			expect(posted).toEqual([]);
		} finally {
			await run.stop();
		}
	});

	test("takes 10 messages a minute and then answers Busy", async () => {
		const run = await simRun(undefined, { team: team() });

		try {
			const sdk = connect(run.layout.socket);

			for (let i = 0; i < 10; i++) expect((await sdk.core.message("bob", `m${i}`)).isOk()).toBe(true);
			expect(await sdk.core.message("bob", "one too many")).toMatchObject({ status: "error", error: { kind: "Busy" } });
			expect(posted).toHaveLength(10);
		} finally {
			await run.stop();
		}
	});

	test("is refused with a clear message in a run with no team, and the roster request answers the player and the team", async () => {
		const alone = await simRun();

		try {
			expect(await connect(alone.layout.socket).core.message("bob", "hi")).toMatchObject({ status: "error", error: { kind: "BadArgument", message: expect.stringContaining("no team") } });
		} finally {
			await alone.stop();
		}

		const run = await simRun(undefined, { team: team("cy") });

		try {
			expect((await connect(run.layout.socket).core.send({ kind: "team.roster" })).unwrap()).toEqual({ player: "cy", roster: ROSTER });
		} finally {
			await run.stop();
		}
	});
});

describe("the message command", () => {
	const message = async (socket: string, ...args: string[]) => {
		const ran = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "mcsdk", "commands", "message.ts"), ...args], {
			env: { ...process.env, MCSDK_BROKER: socket },
			stdout: "pipe",
			stderr: "pipe",
		});

		return { code: await ran.exited, out: await new Response(ran.stdout).text(), err: await new Response(ran.stderr).text() };
	};

	test("sends the words after the name as one text, prints the roster, and exits 1 with the reason when refused", async () => {
		const posted: MailLine[] = [];
		const run = await simRun(undefined, { team: { player: "ann", roster: ROSTER, post: (line) => posted.push(line) } });

		try {
			expect(await message(run.layout.socket, "bob", "meet", "at the", "river")).toMatchObject({ code: 0, out: "sent to bob\n" });
			expect(posted).toMatchObject([{ from: "ann", to: "bob", text: "meet at the river" }]);
			expect((await message(run.layout.socket, "--roster")).out).toBe("ann (you)\nbob\ncy\n");
			expect(await message(run.layout.socket, "zed", "hi")).toMatchObject({ code: 1, err: expect.stringContaining("zed is not on the team") });
			expect((await message(run.layout.socket, "bob")).code).toBe(2);
		} finally {
			await run.stop();
		}
	});
});

describe("a runtime with a team", () => {
	test("puts a mailbox line for its player into the events as a message, posts what its programs send, and shows the team in the manifest and HARNESS.md", async () => {
		makeTeam();
		const t = await simRuntime({ team: teamAt(dir, "bob").unwrap() });

		try {
			const sdk = connect(t.runtime.layout.socket);
			const head = (await sdk.core.events.read({ cursor: null })).unwrap().cursor;

			appendFileSync(join(dir, "mail.jsonl"), line(mail("ann", "cy", "not for bob")) + line(mail("ann", "bob", "hello bob")) + line(mail("cy", "all", "hello all")));
			const batch = (await sdk.core.events.read({ cursor: head, waitMs: 5000 })).unwrap();

			await sdk.core.message("ann", "on my way");
			const messages = [...batch.events, ...(await sdk.core.events.read({ cursor: batch.cursor, waitMs: 1000 })).unwrap().events].flatMap((event) => (event.kind === "message" ? [event] : []));

			expect(messages.map(({ from, to, text }) => ({ from, to, text }))).toEqual([
				{ from: "ann", to: "bob", text: "hello bob" },
				{ from: "cy", to: "all", text: "hello all" },
			]);
			expect(readFileSync(join(dir, "mail.jsonl"), "utf8").trimEnd().split("\n").at(-1)).toContain('"from":"bob","to":"ann","text":"on my way"');
			expect(JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")).team).toEqual({ dir, roster: ROSTER });
			expect(readFileSync(join(t.runtime.layout.workspace, "docs", "HARNESS.md"), "utf8")).toContain("The team: ann, bob (you), cy.");
		} finally {
			await t.stop();
		}
	});
});
