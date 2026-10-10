/**
 * One real call to each model service, to prove the wire format. Run it by hand: `bun run src/player/smoke.ts haiku|decider|sonnet|all`.
 * Every exchange goes to a run directory (`logs/runs/<stamp>-player-smoke`) through the ordinary RunLog. No header is recorded: the keys live in headers.
 * Budget: the Decider must cost under $0.001, Sonnet gets at most three calls.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import { type Frame, REPO_ROOT } from "../bridge.ts";
import { DEFAULT_LOOP } from "../config.ts";
import { localIso } from "../log.ts";
import { newManifest, sha256 } from "../manifest.ts";
import { apiKeyFromModelsFile, type Brain, ModelError, type ModelRequest, SONNET_5_5_SUMMARIZED, endpointBrain } from "../model.ts";
import { PROMPTS_DIR } from "../prompt.ts";
import { type CallError, type CallRecord, type FrameRef, redactRequest, replyMeta, RunLog } from "../runlog.ts";
import { move, Rig } from "../../test/player/support.ts";
import { instant, text, type MessageId } from "./ids.ts";
import { buildPacket, type ControlPacket, selectMemory, threadStrategy } from "./packet.ts";
import { DecisionError } from "./policy/policy.ts";
import { controlContext } from "./policy/classifier.ts";
import { deciderModel, deciderProvider, type DeciderRequest } from "./policy/decider.ts";
import { haikuMockModel, haikuMockProvider } from "./policy/haiku-mock.ts";
import { sonnetDriver } from "./policy/sonnet-driver.ts";

const SERVICES = ["haiku", "decider", "sonnet", "all"] as const;
type Service = (typeof SERVICES)[number];
const FRAME_FILE = join(REPO_ROOT, "agent-ts", "test", "fixtures", "lava-start.png");
const DECIDER_COST_CEILING_USD = 0.001;
const SONNET_MAX_CALLS = 3;
const CALL_TIMEOUT_MS = 90_000;

const service = (process.argv[2] ?? "all") as Service;
if (!SERVICES.includes(service)) {
	console.error("usage: bun run src/player/smoke.ts haiku|decider|sonnet|all");
	process.exit(2);
}

type Row = { service: string; ok: boolean; latencyMs: number | null; inputTokens: number | null; outputTokens: number | null; costUsd: number | null; note: string };
const rows: Row[] = [];

const localStamp = () => localIso(Date.now()).slice(0, 19).replace(/\D/g, "").replace(/^(\d{8})/, "$1-");
const runDir = join(REPO_ROOT, "logs", "runs", `${localStamp()}-player-smoke`);
mkdirSync(runDir, { recursive: true });
const recorder = new RunLog(
	runDir,
	newManifest({
		runId: basename(runDir),
		label: "player-smoke",
		objective: "one real call to each model service of the player",
		nowMs: Date.now(),
		repoRoot: REPO_ROOT,
		argv: process.argv.slice(2),
		spec: SONNET_5_5_SUMMARIZED,
		prompts: { dir: PROMPTS_DIR, variant: "v01" },
		limits: { seconds: 0, maxSteps: 0 },
		loop: DEFAULT_LOOP,
		context: {},
		store: null,
	}),
);
recorder.begin(false);

const png = new Uint8Array(readFileSync(FRAME_FILE));
const frame: Frame = { id: 1, png, ageMsAtFetch: 0, fetchedAtMs: Date.now() };
const frameRef: FrameRef = recorder.saveFrame(frame);

const rig = new Rig().boot();
const observation = { ...rig.observation(0), image: { sha256: sha256(png), bytes: png.length } };
const readFrame = () => png;

/** The request, response and timing of each HTTP call a service made, kept as the service sent it. Headers are not kept. */
type Exchange = { request: JsonObject; status: number; responseHeaders: Record<string, string>; response: JsonObject; startedAtMs: number; latencyMs: number };

function capturingFetch(into: Exchange[]): typeof globalThis.fetch {
	return (async (url: string | URL | Request, init?: RequestInit) => {
		const startedAtMs = Date.now();
		const started = performance.now();
		const response = await fetch(url, init);
		const body = (await response
			.clone()
			.json()
			.catch(() => ({}))) as JsonObject;
		const responseHeaders = Object.fromEntries([...response.headers].filter(([name]) => name !== "set-cookie"));
		into.push({ request: JSON.parse(String(init?.body ?? "{}")) as JsonObject, status: response.status, responseHeaders, response: body, startedAtMs, latencyMs: performance.now() - started });
		return response;
	}) as typeof globalThis.fetch;
}

const callError = (error: unknown): CallError =>
	error instanceof ModelError
		? { name: error.name, message: error.message, status: error.status, body: error.body }
		: { name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : String(error), status: null, body: null };

let round = 0;
function recordCall(call: string, request: ModelRequest, exchange: { startedAtMs: number; latencyMs: number; response: CallRecord["response"]; text: string | null; usage: JsonObject | null; error: CallError | null }): void {
	const meta = replyMeta(exchange.response ?? undefined);
	recorder.call({
		call,
		round: round++,
		frame_id: frame.id,
		frame: frameRef,
		frame_age_fetch_ms: 0,
		frame_age_ask_ms: 0,
		started_at: localIso(exchange.startedAtMs),
		ended_at: localIso(exchange.startedAtMs + exchange.latencyMs),
		latency_ms: Math.round(exchange.latencyMs),
		steer: [],
		request: redactRequest(request, frameRef),
		response: exchange.response,
		reply_text: exchange.text,
		usage: exchange.usage,
		stop_reason: meta.stopReason,
		model_id: meta.modelId,
		request_id: meta.requestId,
		message_id: meta.messageId,
		thinking_summary: meta.thinkingSummary,
		error: exchange.error,
		timed_out: false,
	});
}

const controlPacket = (): ControlPacket => ({
	kind: "fast",
	basis: { observation: observation.id, activityRevision: rig.state.activityRevision, safetyRevision: rig.state.safetyRevision, inputCursor: rig.state.cursor, memoryRevision: rig.state.memory.revision, fence: rig.state.control.fence, path: "fast" },
	observation: { id: observation.id, ageMs: 0, screen: "play", image: observation.image },
	intent: { instruction: "Walk toward the open area ahead.", allowed: ["move", "look"] },
	input: { running: null, remainingMs: null },
	outcomes: [],
});

const answersLine = (answers: Record<string, { type: string; choice?: string; probability?: number }>): string =>
	Object.entries(answers)
		.map(([id, a]) => `${id}=${a.type === "choice" ? a.choice : a.probability?.toFixed(2)}`)
		.join(" ");

async function smokeHaiku(): Promise<void> {
	for (const samples of [1, 3]) {
		const exchanges: Exchange[] = [];
		const models = createModels();
		models.setProvider(haikuMockProvider({ samples, fetch: capturingFetch(exchanges) }));
		const started = performance.now();
		const result = await models.classify(haikuMockModel(), controlContext(controlPacket(), png), { timeoutMs: 30_000 });
		const latencyMs = performance.now() - started;
		for (const x of exchanges) {
			// The Haiku body has `output_config.format`, which ModelRequest has no field for. redactRequest only touches the image, so the cast is safe.
			const usage = (x.response.usage ?? null) as JsonObject | null;
			const content = Array.isArray(x.response.content) ? (x.response.content as { type: string; text?: string }[]) : [];
			recordCall(`haiku-${samples}-sample`, x.request as unknown as ModelRequest, {
				startedAtMs: x.startedAtMs,
				latencyMs: x.latencyMs,
				response: { status: x.status, headers: x.responseHeaders, body: x.response },
				text: content.map((b) => b.text ?? "").join(""),
				usage,
				error: x.status >= 400 ? { name: "HttpError", message: `HTTP ${x.status}`, status: x.status, body: JSON.stringify(x.response) } : null,
			});
		}
		const ok = result.stopReason === "stop";
		rows.push({ service: `haiku ${samples}-sample`, ok, latencyMs, inputTokens: result.usage?.input ?? null, outputTokens: result.usage?.output ?? null, costUsd: result.usage?.cost.total ?? null, note: ok ? answersLine(result.answers) : (result.errorMessage ?? "") });
		if (!ok) return console.error(`haiku unreachable or failing: ${result.errorMessage}`);
	}
}

async function smokeDecider(): Promise<void> {
	const exchanges: Exchange[] = [];
	const models = createModels();
	models.setProvider(deciderProvider({ fetch: capturingFetch(exchanges) }));
	const started = performance.now();
	const result = await models.classify(deciderModel(), controlContext(controlPacket(), png), { timeoutMs: 30_000 });
	const latencyMs = performance.now() - started;
	for (const x of exchanges) {
		const request = x.request as unknown as DeciderRequest;
		const redacted = { ...request, state: request.state.map((part) => (typeof part === "string" ? part : { type: "image_url", frame: frameRef })) };
		recorder.event("decider_call", { request: redacted, status: x.status, response: x.response, usage: x.response.usage ?? null, latency_ms: Math.round(x.latencyMs), frame: frameRef });
	}
	const cost = result.usage?.cost.total ?? null;
	const overBudget = cost !== null && cost >= DECIDER_COST_CEILING_USD;
	const ok = result.stopReason === "stop" && !overBudget;
	rows.push({ service: "decider", ok, latencyMs, inputTokens: result.usage?.input ?? null, outputTokens: result.usage?.output ?? null, costUsd: cost, note: overBudget ? `ABORTED: cost ${cost} is not under ${DECIDER_COST_CEILING_USD}` : ok ? answersLine(result.answers) : (result.errorMessage ?? "") });
}

/** Wraps a brain so each exchange reaches the recorder as the endpoint answered it. */
function recordingBrain(inner: Brain): Brain {
	return async (request, signal) => {
		const startedAtMs = Date.now();
		const started = performance.now();
		try {
			const reply = await inner(request, signal);
			recordCall("sonnet-driver", request, { startedAtMs, latencyMs: performance.now() - started, response: reply.response ?? null, text: reply.text, usage: reply.usage, error: null });
			return reply;
		} catch (error) {
			recordCall("sonnet-driver", request, { startedAtMs, latencyMs: performance.now() - started, response: null, text: null, usage: null, error: callError(error) });
			throw error;
		}
	};
}

async function smokeSonnet(): Promise<void> {
	for (const direction of ["forward", "left", "forward"] as const) {
		rig.reply(rig.start(), { kind: "act", action: move(direction, 250), memory: null });
		rig.advance(800);
	}
	rig.send({ kind: "message", message: { id: "u1" as MessageId, kind: "message", text: text("Pick something useful to do here and start on it."), at: instant(rig.t) } });
	const strategy = threadStrategy();
	const packet = buildPacket({ state: rig.state, observation, memory: selectMemory(rig.state, strategy), now: instant(rig.t), strategy });
	const driver = sonnetDriver({
		brain: recordingBrain(endpointBrain(apiKeyFromModelsFile())),
		readFrame,
		onRequest: (size) => {
			recorder.event("driver_request_size", { ...size });
			console.log(`sonnet request: ${size.chars} chars, ${size.imageCount} image(s), ${size.bytes} image bytes`);
		},
	});
	let transportFailures = 0;
	for (let call = 1; call <= SONNET_MAX_CALLS; call += 1) {
		const before = performance.now();
		const recorded = (): CallRecord | null => {
			try {
				return JSON.parse(readFileSync(join(runDir, "calls.jsonl"), "utf8").trim().split("\n").at(-1)!) as CallRecord;
			} catch {
				return null;
			}
		};
		try {
			const reply = await driver.decide({ packet, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
			const usage = recorded()?.usage as { input_tokens?: number; output_tokens?: number } | null;
			rows.push({ service: `sonnet call ${call}`, ok: true, latencyMs: performance.now() - before, inputTokens: usage?.input_tokens ?? null, outputTokens: usage?.output_tokens ?? null, costUsd: null, note: `reply kind ${reply.kind}` });
			return;
		} catch (error) {
			const usage = recorded()?.usage as { input_tokens?: number; output_tokens?: number } | null;
			const why = error instanceof DecisionError ? error.why : "error";
			rows.push({ service: `sonnet call ${call}`, ok: false, latencyMs: performance.now() - before, inputTokens: usage?.input_tokens ?? null, outputTokens: usage?.output_tokens ?? null, costUsd: null, note: `${why}: ${error instanceof Error ? error.message : String(error)}` });
			if (why === "transport") transportFailures += 1;
			if (transportFailures >= 2) return console.error("sonnet unreachable");
		}
	}
}

try {
	if (service === "haiku" || service === "all") await smokeHaiku();
	if (service === "decider" || service === "all") await smokeDecider();
	if (service === "sonnet" || service === "all") await smokeSonnet();
} finally {
	recorder.end({ outcome: "stopped", steps: null });
}

const cell = (value: number | null, digits = 0): string => (value === null ? "-" : value.toFixed(digits));
console.log(`run: ${runDir}`);
console.log(["service".padEnd(18), "ok".padEnd(6), "latency_ms".padStart(10), "in_tok".padStart(8), "out_tok".padStart(8), "cost_usd".padStart(12), "  note"].join(" "));
for (const row of rows) {
	console.log([row.service.padEnd(18), String(row.ok).padEnd(6), cell(row.latencyMs).padStart(10), cell(row.inputTokens).padStart(8), cell(row.outputTokens).padStart(8), cell(row.costUsd, 7).padStart(12), ` ${row.note}`].join(" "));
}
process.exit(rows.every((row) => row.ok) ? 0 : 1);
