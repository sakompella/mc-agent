import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../../mcsdk/src/client.ts";
import { simRun, simRuntime } from "./support.ts";

const PROGRAM = { program: { path: "/work/code/watch.ts", source: null } };

test("a note goes into the events under its execution and program, answers its seq and is traced", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket, () => PROGRAM);
		const noted = (await sdk.core.notify("health 20 -> 14")).unwrap();
		const { events } = (await sdk.core.events.read({ cursor: noted.seq - 1 })).unwrap();
		const line = run.lines().find((traced) => traced.name === "notify");

		expect(events).toEqual([{ kind: "note", execution: expect.stringMatching(/^x-/), program: "/work/code/watch.ts", text: "health 20 -> 14", seq: noted.seq, time: expect.any(String) }]);
		expect(line).toMatchObject({ execution: events[0]?.kind === "note" ? events[0].execution : "", status: "ok", attrs: { seq: noted.seq, text: "health 20 -> 14" } });
	} finally {
		await run.stop();
	}
});

test("the run takes 10 notes a minute from all its executions together; the next is Busy and goes nowhere", async () => {
	const run = await simRun();

	try {
		const first = connect(run.layout.socket);
		const second = connect(run.layout.socket);
		const head = (await first.core.events.read({ cursor: null })).unwrap().cursor;

		for (let i = 0; i < 10; i++) expect((await (i % 2 === 0 ? first : second).core.notify(`note ${i}`)).isOk()).toBe(true);
		expect(await second.core.notify("one too many")).toMatchObject({ status: "error", error: { kind: "Busy" } });
		const { events } = (await first.core.events.read({ cursor: head })).unwrap();

		expect(events.flatMap((event) => (event.kind === "note" ? [event.text] : []))).toEqual(Array.from({ length: 10 }, (_, i) => `note ${i}`));
	} finally {
		await run.stop();
	}
});

test("a fork's socket refuses notify, and a blank or overlong note is BadArgument", async () => {
	const run = await simRun();

	try {
		const fork = connect(`${run.layout.socket}.fork`);
		const main = connect(run.layout.socket);
		const head = (await main.core.events.read({ cursor: null })).unwrap().cursor;

		expect(await fork.core.notify("from a fork")).toMatchObject({ status: "error", error: { kind: "NoControl" } });
		expect(await main.core.notify(" \n ")).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "text" } });
		expect(await main.core.notify("x".repeat(1001))).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "text" } });
		expect((await main.core.events.read({ cursor: head })).unwrap().events.filter((event) => event.kind === "note")).toEqual([]);
	} finally {
		await run.stop();
	}
});

test("/work/events.jsonl holds every event of the journal as one JSON line, in order, as it grows", async () => {
	const t = await simRuntime();

	try {
		const sdk = connect(t.runtime.layout.socket);

		t.sim.chat.arrive("Alex", "hello");
		await sdk.core.notify("a note");
		await Bun.sleep(400);
		const { events } = await t.runtime.events.read(0, 0);

		const logged = readFileSync(join(t.runtime.layout.workspace, "events.jsonl"), "utf8")
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));

		expect(events.map(({ kind }) => kind)).toEqual(expect.arrayContaining(["chat", "note", "hud.changed"]));
		expect(logged).toEqual(events);
	} finally {
		await t.stop();
	}
});
