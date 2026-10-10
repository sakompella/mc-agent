import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { DEFAULT_LOOP } from "../src/config.ts";
import { newManifest } from "../src/manifest.ts";
import { SONNET_5_5_SUMMARIZED } from "../src/model.ts";
import { runEpisode } from "../src/run.ts";
import { RunLog } from "../src/runlog.ts";
import { deleteStore, exportAndVerify, storeFiles, verifyExport } from "../src/store-export.ts";
import { retireStore } from "../src/store.ts";
import { done, FakeGame, FIXTURE_PROMPTS, forward, ManualClock, scriptedBrain } from "./support.ts";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(Array.from({ length: 600 }, (_, i) => (i * 7) % 256))]);

const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);

/** A store with the shape of pi-durable's tables: plain columns, JSON `record` and `content` columns, a composite key, an image, text that does not re-encode. */
function makeStore(dir: string, extra: (db: Database) => void = () => {}): string {
	const path = join(dir, "episode.sqlite");
	const db = new Database(path, { create: true });
	db.run("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL) STRICT");
	db.run("CREATE TABLE document_revisions (document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (document_id, seq)) STRICT");
	db.run("CREATE TABLE durable_metadata (singleton INTEGER PRIMARY KEY, next_id TEXT NOT NULL, next_seq INTEGER NOT NULL) STRICT");
	const record = (value: unknown) => JSON.stringify(value);
	db.run("INSERT INTO entries VALUES (1, 1, NULL, 1, ?)", [record({ model: [{ role: "user", content: [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }, { type: "text", text: "héllo \u2028 \ud83d\ude00" }] }] })]);
	db.run("INSERT INTO entries VALUES (2, 1, 1, 2, ?)", ['{"spaced": 1,  "out": [1, 2]}']);
	db.run("INSERT INTO entries VALUES (3, 1, NULL, 3, ?)", ['{"big":12345678901234567890,"ratio":1e21}']);
	db.run("INSERT INTO entries VALUES (4, 1, NULL, 4, ?)", [record({ same: PNG.toString("base64"), short: "iVBORw0KGgo=" })]);
	db.run("INSERT INTO document_revisions VALUES (7, 1, 'base', 1, ?)", [record({ objective: "walk" })]);
	db.run("INSERT INTO document_revisions VALUES (7, 12, 'delta', 1, ?)", [record([["s", ["step"], 1]])]);
	db.run("INSERT INTO durable_metadata VALUES (1, '43', 103)");
	extra(db);
	db.close();
	return path;
}

const fresh = () => mkdtempSync(join(tmpdir(), "agent-ts-store-"));

describe("a store as text", () => {
	test("every row is exported, images become files that match their hash, and the rebuilt rows equal the database", () => {
		const dir = fresh();
		const run = join(dir, "run");
		const report = exportAndVerify(makeStore(dir), run);
		expect(report.problems).toEqual([]);
		expect(report.ok).toBe(true);
		expect(report.tables).toEqual({ entries: { rows: 4, exported: 4 }, document_revisions: { rows: 2, exported: 2 }, durable_metadata: { rows: 1, exported: 1 } });
		expect(report.images).toBe(2);
		const exported = lines(join(run, "store.jsonl")).map((l) => JSON.parse(l) as { table: string; id: number | null; json: Record<string, unknown>; raw_json: Record<string, string> });
		expect(exported.map((l) => [l.table, l.id])).toEqual([["entries", 1], ["entries", 2], ["entries", 3], ["entries", 4], ["document_revisions", null], ["document_revisions", null], ["durable_metadata", null]]);
		expect(readFileSync(join(run, "store.jsonl"), "utf8")).not.toContain(PNG.toString("base64"));
		expect(readdirSync(join(run, "frames"))).toHaveLength(1);
		expect(Object.keys(exported[1]!.raw_json)).toEqual(["record"]);
		expect(Object.keys(exported[2]!.raw_json)).toEqual(["record"]);
		expect(Object.keys(exported[0]!.json)).toEqual(["record"]);
	});

	test("an image the run already saved is not saved again", () => {
		const dir = fresh();
		const run = join(dir, "run");
		const log = new RunLog(run, newManifest({ runId: "r", label: "t", objective: "o", nowMs: 0, repoRoot: dir, argv: [], spec: SONNET_5_5_SUMMARIZED, prompts: { dir: join(import.meta.dir, "fixtures", "prompts"), variant: "v01" }, limits: { seconds: 1, maxSteps: 1 }, loop: DEFAULT_LOOP, context: {}, store: null }));
		log.begin(false);
		const saved = log.saveFrame({ id: 5, png: PNG, ageMsAtFetch: 0, fetchedAtMs: 0 });
		expect(exportAndVerify(makeStore(dir), run).ok).toBe(true);
		expect(readdirSync(join(run, "frames"))).toEqual([saved.file.replace("frames/", "")]);
	});

	test("the check fails when a row is missing, a value was changed, or an image file was altered", () => {
		const dir = fresh();
		const store = makeStore(dir);
		const run = join(dir, "run");
		exportAndVerify(store, run);
		const original = readFileSync(join(run, "store.jsonl"), "utf8");
		const file = join(run, "store.jsonl");

		writeFileSync(file, original.split("\n").slice(1).join("\n"));
		expect(verifyExport(store, run).problems.join()).toContain("entries: 4 rows, 3 exported");

		writeFileSync(file, original.replace('"commit_seq":2', '"commit_seq":22'));
		expect(verifyExport(store, run).ok).toBe(false);

		writeFileSync(file, original.replace('\\"out\\":', '\\"out2\\":'));
		expect(verifyExport(store, run).ok).toBe(false);

		writeFileSync(file, original);
		expect(verifyExport(store, run).ok).toBe(true);
		const frame = join(run, "frames", readdirSync(join(run, "frames"))[0]!);
		writeFileSync(frame, Buffer.concat([PNG, Buffer.from([1])]));
		expect(verifyExport(store, run).problems.join()).toContain("does not match its hash");
	});

	test("a store is deleted with its sidecars only after the export is verified, and the manifest records the check", async () => {
		const dir = fresh();
		const store = makeStore(dir);
		writeFileSync(`${store}.steer`, "hi\n");
		writeFileSync(`${store}.rundir`, "x\n");
		const run = join(dir, "run");
		const log = new RunLog(run, newManifest({ runId: "run", label: "t", objective: "o", nowMs: 0, repoRoot: dir, argv: [], spec: SONNET_5_5_SUMMARIZED, prompts: { dir: join(import.meta.dir, "fixtures", "prompts"), variant: "v01" }, limits: { seconds: 1, maxSteps: 1 }, loop: DEFAULT_LOOP, context: {}, store }));
		log.begin(false);
		log.end({ outcome: "reached", steps: 3 });
		expect(storeFiles(store)).toHaveLength(3);
		expect(await retireStore(log, store, run)).toBe(true);
		expect(storeFiles(store)).toEqual([]);
		expect(existsSync(store)).toBe(false);
		const manifest = JSON.parse(readFileSync(join(run, "manifest.json"), "utf8"));
		expect(manifest).toMatchObject({ store_deleted: true, store_export: { verified: true, rows: 7, tables: { entries: 4, document_revisions: 2, durable_metadata: 1 }, images: 2 } });
		expect(manifest.size.files).toBeGreaterThan(3);
	});

	test("a store that cannot be exported stays, and the manifest says so", async () => {
		const dir = fresh();
		const store = makeStore(dir, (db) => {
			db.run("CREATE TABLE blobs (id INTEGER PRIMARY KEY, data BLOB)");
			db.run("INSERT INTO blobs VALUES (1, x'0102')");
		});
		const run = join(dir, "run");
		const log = new RunLog(run, newManifest({ runId: "run", label: "t", objective: "o", nowMs: 0, repoRoot: dir, argv: [], spec: SONNET_5_5_SUMMARIZED, prompts: { dir: join(import.meta.dir, "fixtures", "prompts"), variant: "v01" }, limits: { seconds: 1, maxSteps: 1 }, loop: DEFAULT_LOOP, context: {}, store }));
		log.begin(false);
		log.end({ outcome: "reached", steps: 1 });
		expect(await retireStore(log, store, run)).toBe(false);
		expect(existsSync(store)).toBe(true);
		const manifest = JSON.parse(readFileSync(join(run, "manifest.json"), "utf8"));
		expect(manifest).toMatchObject({ store_deleted: false, store_export: { verified: false } });
		expect(manifest.store_export.problems[0]).toContain("export failed");
	});

	test("a real pi-durable store of a finished episode exports and verifies", async () => {
		const dir = fresh();
		const store = join(dir, "episode.sqlite");
		const clock = new ManualClock();
		const game = new FakeGame(clock);
		await runEpisode({
			storage: await openNodeSqliteStorage(store),
			game,
			clock,
			brain: scriptedBrain([forward(), forward(), done]).brain,
			model: SONNET_5_5_SUMMARIZED,
			prompts: FIXTURE_PROMPTS,
			episode: { objective: "o", seconds: 60, maxSteps: 50, logPath: join(dir, "steps.jsonl") },
		});
		const report = exportAndVerify(store, join(dir, "run"));
		expect(report.problems).toEqual([]);
		expect(report.tables.entries).toBeDefined();
		expect(report.tables.document_revisions!.rows).toBeGreaterThan(0);
		deleteStore(store);
		expect(existsSync(store)).toBe(false);
	});
});
