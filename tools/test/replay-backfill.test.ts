import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { parseJson } from "@lamo/core/python-json";
import { jsonText } from "@lamo/liveeval/run-files";
import { Effect } from "effect";
import { ClientboundPhases, packet, varInt } from "../src/mc-wire.ts";
import { McprWriter, metaData } from "../src/mcpr.ts";
import { backfill } from "../src/replay-backfill.ts";
import { Sets } from "../src/site.ts";
import { fixtureCheckout } from "../src/testing/fixture-checkout.ts";

const DATE = Date.UTC(2026, 10, 22, 8);

test("a run without a replay gets one cut from its server's spool, named in run.json and nothing else changed; the spool is only read", async () => {
	const server = mkdtempSync(join(tmpdir(), "server-"));
	const spool = join(server, "replays");

	const root = fixtureCheckout(
		new Map([
			["run/site.env", `MC_SERVER_HOST=127.0.0.1\nMC_REPLAY_PORT=35565\nMC_SERVER_DIR=${server}\n`],
			["run/sets/lamo_e4.env", "MC_PLAYER=lamo_e4\nMC_PLAYER_OF=lamo\nMC_CLIENT_PORT=8790\nMC_CLIENT_TOKEN_FILE=/t/e4.token\n"],
		]),
	);

	mkdirSync(spool);

	const connection = { date: DATE, player: "lamo_e4", serverName: "127.0.0.1:25565", start: DATE, part: 0 };
	const writer = new McprWriter(join(spool, "lamo_e4-20261122-080000.mcpr"), connection);
	const phases = new ClientboundPhases();
	const rows = [packet(0x02, Buffer.alloc(16, 1), varInt(0), varInt(0)), packet(0x03), packet(0x30, Buffer.from([0, 0, 0, 7]), Buffer.alloc(20)), packet(0x0c), packet(0x50, Buffer.alloc(8))];

	for (const [index, bytes] of rows.entries()) {
		phases.read(bytes);
		writer.record(index * 1000, bytes);
	}

	await writer.finish(metaData(connection, phases, 4000));

	const spoolBefore = readdirSync(spool).map((name) => [name, statSync(join(spool, name)).mtimeMs]);

	const runDir = (name: string, content: string): string => {
		const dir = join(root, "logs", "runs", name);

		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "run.json"), content);

		return dir;
	};

	const record = {
		schema_version: 1,
		outcome: "scored",
		trial: { run_id: "r", set: "lamo_e4", player: "lamo_e4", started_at: new Date(DATE + 2000).toISOString(), ended_at: new Date(DATE + 9000).toISOString() },
		seed: 2n ** 60n,
		recordings: { server: null, client_frames: null },
	};

	const liveevals = runDir("run-a", `${jsonText(record, 2)}\n`);
	const handEdited = runDir("run-b", JSON.stringify({ ...record, seed: 1 }, null, 4));

	const run = (dir: string, dryRun: boolean) =>
		backfill(root, dir, { dryRun, since: 0, set: undefined }).pipe(Effect.provide(Sets.layer(root, {})), Effect.provide(BunServices.layer), Effect.runPromise);

	expect(await run(liveevals, true)).toBe("run-a: would cut lamo_e4 on lamo from lamo_e4-20261122-080000.mcpr");
	expect(readdirSync(liveevals)).toEqual(["run.json"]);
	expect(await run(liveevals, false)).toMatch(/^run-a: cut replays\/lamo_e4\.mcpr \(\d+ bytes\) from lamo_e4-20261122-080000\.mcpr; recordings\.replay added to run\.json$/);

	const after = readFileSync(join(liveevals, "run.json"), "utf8");
	const replay = { file: "replays/lamo_e4.mcpr", bytes: statSync(join(liveevals, "replays", "lamo_e4.mcpr")).size, sources: [join(spool, "lamo_e4-20261122-080000.mcpr")] };

	expect(after).toBe(`${jsonText({ ...record, recordings: { ...record.recordings, replay } }, 2)}\n`);
	expect(parseJson(after)).toMatchObject({ seed: 2n ** 60n });
	expect(await run(liveevals, false)).toBe("run-a: skip, has recordings.replay");
	expect(await run(handEdited, false)).toMatch(/so the record is in replays\/backfill\.json$/);
	expect(readFileSync(join(handEdited, "run.json"), "utf8")).toBe(JSON.stringify({ ...record, seed: 1 }, null, 4));
	expect(readdirSync(spool).map((name) => [name, statSync(join(spool, name)).mtimeMs])).toEqual(spoolBefore);
});
