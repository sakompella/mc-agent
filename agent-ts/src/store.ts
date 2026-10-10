import { deleteStore, type ExportReport, exportAndVerify } from "./store-export.ts";
import type { RunLog } from "./runlog.ts";

/**
 * The store is working state for a resume, not a log. Once its episode is over, everything in it goes to the run directory as
 * text (`store.jsonl`, `frames/`). It is deleted only when `verifyExport` rebuilt every row from those files. A store that fails
 * the check stays, and the manifest says so.
 */
export async function retireStore(runLog: RunLog, storePath: string, runDir: string): Promise<boolean> {
	let report: ExportReport;
	try {
		report = exportAndVerify(storePath, runDir);
	} catch (error) {
		report = { ok: false, problems: [`export failed: ${(error as Error).message}`], tables: {}, rows: 0, images: 0, image_bytes: 0, store_bytes: 0, store_jsonl_bytes: 0, store_jsonl_sha256: "" };
	}
	if (report.ok) deleteStore(storePath);
	runLog.update({
		store: storePath,
		store_deleted: report.ok,
		store_export: {
			verified: report.ok,
			rows: report.rows,
			tables: Object.fromEntries(Object.entries(report.tables).map(([name, t]) => [name, t.rows])),
			images: report.images,
			store_bytes: report.store_bytes,
			store_jsonl_sha256: report.store_jsonl_sha256,
			problems: report.problems,
		},
	});
	console.error(report.ok ? `store exported to ${runDir}/store.jsonl, verified, deleted` : `store export FAILED verification, store kept: ${report.problems.join("; ")}`);
	return report.ok;
}
