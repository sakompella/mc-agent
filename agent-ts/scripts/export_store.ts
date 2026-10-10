// Exports a pi-durable store to text in a run directory and verifies it. Usage: bun export_store.ts <store.sqlite> <run-dir> [--delete]
// --delete removes the store (and its WAL, shm, steer and rundir files) only when the verification passed. The report is printed as JSON.
import { deleteStore, exportAndVerify } from "../src/store-export.ts";

const [store, runDir, flag] = process.argv.slice(2);
if (store === undefined || runDir === undefined || (flag !== undefined && flag !== "--delete")) {
	console.error("usage: bun export_store.ts <store.sqlite> <run-dir> [--delete]");
	process.exit(2);
}
const report = exportAndVerify(store, runDir);
const deleted = flag === "--delete" && report.ok;
if (deleted) deleteStore(store);
console.log(JSON.stringify({ ...report, deleted }));
process.exit(report.ok ? 0 : 1);
