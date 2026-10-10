import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./manifest.ts";

/**
 * Turns a pi-durable SQLite store into text: `store.jsonl` in a run directory, one line per row of every table, and the
 * base64 images of the rows as files in `frames/`. `verifyExport` rebuilds every row from those files alone and compares it to the
 * database, byte for byte. Only after that passes may the store be deleted.
 *
 * A line is `{"table", "id", "columns": {...}, "json": {...}, "raw_json": {...}}`. `columns` holds the plain columns. The JSON
 * columns (`record`, `content`) are in `json` as objects when `JSON.stringify` of the parsed object gives back the stored text exactly,
 * and in `raw_json` as the stored text otherwise. A base64 image inside `json` is `{"$image": {file, sha256, bytes}}`.
 */
const JSON_COLUMNS = ["record", "content"] as const;
const IMAGE_KEY = "$image";
const SHA_PREFIX = 12;
const STORE_FILE = "store.jsonl";
const MIN_IMAGE_BASE64 = 256;

type Cell = string | number | null;
type Row = Record<string, Cell>;
type ImageRef = { file: string; sha256: string; bytes: number };
export type StoreLine = { table: string; id: number | null; columns: Row; json: Record<string, unknown>; raw_json: Record<string, string> };

export type ExportReport = {
	ok: boolean;
	problems: string[];
	tables: Record<string, { rows: number; exported: number }>;
	rows: number;
	images: number;
	image_bytes: number;
	store_bytes: number;
	store_jsonl_bytes: number;
	store_jsonl_sha256: string;
};

const PNG = [0x89, 0x50, 0x4e, 0x47];
const JPEG = [0xff, 0xd8, 0xff];
const imageExtension = (bytes: Buffer): "png" | "jpg" | null =>
	PNG.every((b, i) => bytes[i] === b) ? "png" : JPEG.every((b, i) => bytes[i] === b) ? "jpg" : null;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Saves the image in `text` if it is a base64 PNG or JPEG that decodes back to the same text. */
function imageIn(text: string, saveImage: (bytes: Buffer, ext: string) => ImageRef): ImageRef | null {
	if (text.length < MIN_IMAGE_BASE64 || !BASE64.test(text)) return null;
	const bytes = Buffer.from(text, "base64");
	const ext = imageExtension(bytes);
	if (ext === null || bytes.toString("base64") !== text) return null;
	return saveImage(bytes, ext);
}

const mapStrings = (value: unknown, fn: (text: string) => unknown): unknown =>
	typeof value === "string"
		? fn(value)
		: Array.isArray(value)
			? value.map((v) => mapStrings(v, fn))
			: value !== null && typeof value === "object"
				? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]))
				: value;

const isImageMarker = (value: unknown): value is { [IMAGE_KEY]: ImageRef } =>
	value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1 && IMAGE_KEY in value;

/** The reverse of the image substitution, with every file checked against the hash in its marker. */
function restoreImages(value: unknown, readImage: (ref: ImageRef) => Buffer): unknown {
	if (isImageMarker(value)) return readImage(value[IMAGE_KEY]).toString("base64");
	if (Array.isArray(value)) return value.map((v) => restoreImages(v, readImage));
	if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, restoreImages(v, readImage)]));
	return value;
}

const openReadOnly = (path: string) => new Database(path, { readonly: true });

type TableDump = { name: string; rows: Row[] };

function dumpTables(db: Database): TableDump[] {
	const names = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all() as { name: string }[];
	return names.map(({ name }) => ({ name, rows: db.query(`SELECT * FROM "${name}" ORDER BY rowid`).all() as Row[] }));
}

const cellsOk = (row: Row): boolean => Object.values(row).every((v) => v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v))));

const frameName = (hash: string, ext: string) => `frames/store-${hash.slice(0, SHA_PREFIX)}.${ext}`;

/** The frames already in the run directory by sha prefix, so an image the run saved is not saved twice. */
function framesByPrefix(dir: string): Map<string, string> {
	const known = new Map<string, string>();
	if (!existsSync(join(dir, "frames"))) return known;
	for (const name of readdirSync(join(dir, "frames"))) {
		const m = /-([0-9a-f]{12})\.(png|jpg)$/.exec(name);
		if (m !== null) known.set(`${m[1]}.${m[2]}`, `frames/${name}`);
	}
	return known;
}

export function exportStore(dbPath: string, runDir: string): void {
	mkdirSync(join(runDir, "frames"), { recursive: true });
	const known = framesByPrefix(runDir);
	const saveImage = (bytes: Buffer, ext: string): ImageRef => {
		const hash = sha256(bytes);
		const key = `${hash.slice(0, SHA_PREFIX)}.${ext}`;
		let file = known.get(key);
		if (file === undefined || sha256(readFileSync(join(runDir, file))) !== hash) {
			file = frameName(hash, ext);
			writeFileSync(join(runDir, `${file}.tmp`), bytes);
			renameSync(join(runDir, `${file}.tmp`), join(runDir, file));
			known.set(key, file);
		}
		return { file, sha256: hash, bytes: bytes.length };
	};
	const db = openReadOnly(dbPath);
	const lines: string[] = [];
	try {
		for (const { name, rows } of dumpTables(db)) {
			for (const row of rows) {
				if (!cellsOk(row)) throw new Error(`${name}: a cell is not a string, a safe integer or null`);
				const columns: Row = {};
				const json: Record<string, unknown> = {};
				const raw_json: Record<string, string> = {};
				for (const [column, cell] of Object.entries(row)) {
					if (!(JSON_COLUMNS as readonly string[]).includes(column) || typeof cell !== "string") {
						columns[column] = cell;
						continue;
					}
					const parsed: unknown = JSON.parse(cell);
					if (JSON.stringify(parsed) === cell) json[column] = mapStrings(parsed, (text) => {
						const ref = imageIn(text, saveImage);
						return ref === null ? text : { [IMAGE_KEY]: ref };
					});
					else raw_json[column] = cell;
				}
				const id = typeof row.id === "number" ? row.id : null;
				lines.push(JSON.stringify({ table: name, id, columns, json, raw_json } satisfies StoreLine));
			}
		}
	} finally {
		db.close();
	}
	writeFileSync(join(runDir, `${STORE_FILE}.tmp`), lines.map((l) => `${l}\n`).join(""));
	renameSync(join(runDir, `${STORE_FILE}.tmp`), join(runDir, STORE_FILE));
}

/** Rebuilds the rows from `store.jsonl` and the image files, and compares them to the database. */
export function verifyExport(dbPath: string, runDir: string): ExportReport {
	const problems: string[] = [];
	const text = readFileSync(join(runDir, STORE_FILE));
	const exported = text.toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as StoreLine);
	const readImage = (ref: ImageRef): Buffer => {
		const bytes = readFileSync(join(runDir, ref.file));
		if (sha256(bytes) !== ref.sha256 || bytes.length !== ref.bytes) throw new Error(`${ref.file}: does not match its hash`);
		return bytes;
	};
	let images = 0;
	let imageBytes = 0;
	const rebuild = (line: StoreLine): Row => {
		const row: Row = { ...line.columns };
		for (const [column, value] of Object.entries(line.json)) {
			const restored = restoreImages(value, (ref) => {
				images += 1;
				imageBytes += ref.bytes;
				return readImage(ref);
			});
			row[column] = JSON.stringify(restored);
		}
		for (const [column, raw] of Object.entries(line.raw_json)) row[column] = raw;
		return row;
	};
	const db = openReadOnly(dbPath);
	const tables: ExportReport["tables"] = {};
	let rows = 0;
	try {
		const dumped = dumpTables(db);
		const byTable = Map.groupBy(exported, (line) => line.table);
		const unknown = [...byTable.keys()].filter((name) => !dumped.some((t) => t.name === name));
		if (unknown.length > 0) problems.push(`tables in store.jsonl that the database does not have: ${unknown.join(", ")}`);
		for (const { name, rows: stored } of dumped) {
			const lines = byTable.get(name) ?? [];
			tables[name] = { rows: stored.length, exported: lines.length };
			rows += stored.length;
			if (lines.length !== stored.length) {
				problems.push(`${name}: ${stored.length} rows, ${lines.length} exported`);
				continue;
			}
			stored.forEach((row, i) => {
				let rebuilt: Row;
				try {
					rebuilt = rebuild(lines[i]!);
				} catch (error) {
					problems.push(`${name} row ${i}: ${(error as Error).message}`);
					return;
				}
				const same = Object.keys(row).length === Object.keys(rebuilt).length && Object.entries(row).every(([column, cell]) => Object.is(rebuilt[column], cell));
				if (!same) problems.push(`${name} row ${i} (id ${lines[i]!.id}): rebuilt row differs from the database`);
			});
		}
	} finally {
		db.close();
	}
	return {
		ok: problems.length === 0,
		problems: problems.slice(0, 20),
		tables,
		rows,
		images,
		image_bytes: imageBytes,
		store_bytes: Bun.file(dbPath).size,
		store_jsonl_bytes: text.length,
		store_jsonl_sha256: sha256(text),
	};
}

const SIDECARS = ["", "-wal", "-shm"];

/** The files of a store: the database, its WAL and shared-memory files, and the steer file and run pointer next to it. */
export const storeFiles = (dbPath: string): string[] => [...SIDECARS.map((s) => `${dbPath}${s}`), `${dbPath}.steer`, `${dbPath}.rundir`].filter((p) => existsSync(p));

export const deleteStore = (dbPath: string): void => storeFiles(dbPath).forEach((p) => rmSync(p));

/** Exports, verifies, and returns the report. The caller deletes the store only when `ok`. */
export function exportAndVerify(dbPath: string, runDir: string): ExportReport {
	exportStore(dbPath, runDir);
	return verifyExport(dbPath, runDir);
}
