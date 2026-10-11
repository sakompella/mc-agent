import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type ClassifierApi, type ClassifierModel, createModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { LAVA_AHEAD_SHARE, lavaShare } from "./live/pixels.ts";
import { REPO_ROOT } from "./paths.ts";
import { controlContext, DEFAULT_HAZARD_THRESHOLD } from "./policy/classifier.ts";
import { deciderModel, deciderProvider } from "./policy/decider.ts";
import { haikuMockModel, haikuMockProvider } from "./policy/haiku-mock.ts";
import type { ControlPacket } from "./policy/policy.ts";

const USAGE = `usage: bun run src/calibrate-hazard.ts [--labels FILE] [--runs DIR] [--backend decider|haiku|both] [--instruction TEXT] [--out FILE]
Replays labelled saved frames through the movement controller's questions, offline. Every row of --out holds the frame, its label,
the hazard probability and action of each backend, and the lava share of the pixel check. The summary is the share of each label
where a forward step would be stopped: by the pixel check, by each backend, and by either (what the live veto does). Labels: near (lava or a drop within about two blocks straight ahead), ahead (in the path but
farther), far (in view, not in the path), none.`;

const { values } = parseArgs({
	options: {
		labels: { type: "string", default: join(import.meta.dir, "..", "calibration", "hazard-labels.json") },
		runs: { type: "string", default: join(REPO_ROOT, "logs", "runs") },
		backend: { type: "string", default: "both" },
		out: { type: "string", default: `/tmp/hazard-calibration-${Date.now()}.jsonl` },
		instruction: { type: "string", default: "walk to the gold block" },
		help: { type: "boolean", default: false },
	},
});

if (values.help) {
	console.log(USAGE);
	process.exit(0);
}

const LABELS = ["near", "ahead", "far", "none"] as const;

const LabelFile = Type.Array(Type.Object({ run: Type.String(), frame: Type.String(), label: Type.Union(LABELS.map((l) => Type.Literal(l))) }));

const raw: unknown = JSON.parse(readFileSync(values.labels, "utf8"));

if (!Value.Check(LabelFile, raw)) throw new Error(`${values.labels} is not a list of {run, frame, label}`);

const labelled = raw;

const models = createModels();

for (const provider of [deciderProvider(), haikuMockProvider()]) models.setProvider(provider);

const BACKENDS = { decider: deciderModel(), haiku: haikuMockModel() } satisfies Record<string, ClassifierModel<ClassifierApi>>;

type BackendName = keyof typeof BACKENDS;

const isBackend = (name: string): name is BackendName => name in BACKENDS;

const chosen: BackendName[] = values.backend === "both" ? ["decider", "haiku"] : isBackend(values.backend) ? [values.backend] : [];

if (chosen.length === 0) throw new Error(`--backend must be decider, haiku or both\n${USAGE}`);

type Row = { run: string; frame: string; label: (typeof LABELS)[number]; lava: number | null; hazard: Record<string, number | null>; action: Record<string, string | null> };

const never = new AbortController().signal;

async function measure(item: (typeof labelled)[number]): Promise<Row> {
	const png = new Uint8Array(readFileSync(join(values.runs, item.run, "frames", `${item.frame}.png`)));
	const packet: ControlPacket = { image: { sha256: item.frame, bytes: png.length }, ageMs: 300, instruction: values.instruction, input: { running: null, remainingMs: null }, outcomes: [], screen: "game", heightGrid: null };
	const row: Row = { ...item, lava: lavaShare(png), hazard: {}, action: {} };

	for (const name of chosen) {
		const result = await models.classify(BACKENDS[name], controlContext(packet, png), { signal: never, timeoutMs: 20_000 });
		const hazard = result.answers.hazard;
		const action = result.answers.action;
		row.hazard[name] = hazard?.type === "bool" ? hazard.probability : null;
		row.action[name] = action?.type === "choice" ? action.choice : null;
	}

	return row;
}

const rows: Row[] = [];

let next = 0;

const worker = async (): Promise<void> => {
	while (next < labelled.length) {
		const item = labelled[next++]!;
		const row = await measure(item);
		rows.push(row);
		appendFileSync(values.out, `${JSON.stringify(row)}\n`);
	}
};

await Promise.all(Array.from({ length: 4 }, worker));

const share = (subset: readonly Row[], stops: (row: Row) => boolean): string => (subset.length === 0 ? "-" : `${subset.filter(stops).length}/${subset.length}`);

const table = LABELS.map((label) => {
	const subset = rows.filter((row) => row.label === label);
	const model = (name: BackendName) => (row: Row) => (row.hazard[name] ?? 0) > DEFAULT_HAZARD_THRESHOLD;
	const pixels = (row: Row) => (row.lava ?? 0) > LAVA_AHEAD_SHARE;

	const byBackend = chosen.flatMap((name) => [
		[`${name} > ${DEFAULT_HAZARD_THRESHOLD}`, share(subset, model(name))],
		[`${name} or pixels`, share(subset, (row) => model(name)(row) || pixels(row))],
	]);

	return { label, frames: String(subset.length), "lava pixels": share(subset, pixels), ...Object.fromEntries(byBackend) };
});

console.table(table);

console.log(`rows: ${values.out}`);
