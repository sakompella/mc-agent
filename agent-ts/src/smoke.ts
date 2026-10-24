import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { createModels } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Result } from "better-result";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { controlContext } from "./policy/classifier.ts";
import { CLAUDE_PROVIDER, claudeEndpoint, claudeProvider, HAIKU_MEDIUM, type ModelSpec, OPUS_MEDIUM, SONNET_LOW, SONNET_MEDIUM } from "../../sandbox/src/models/claude.ts";
import { describeIntent } from "./describe.ts";
import { carefulMovement, carefulRequest } from "./policy/careful.ts";
import { systemClock } from "../../sandbox/src/bridge/clock.ts";
import { deciderModel, deciderProvider, deciderRequest } from "../../sandbox/src/models/decider.ts";
import { guiRequest, sonnetGui } from "./policy/gui-sonnet.ts";
import { haikuMockModel, haikuMockProvider, haikuRequest } from "./policy/haiku-mock.ts";
import { type ControlPacket, DRIVE_CHOICES, type GuiPacket } from "./policy/policy.ts";
import { REPO_ROOT } from "../../sandbox/src/models/paths.ts";
import { RunRecorder, runDirectory } from "./recorder.ts";
import { FrameStore } from "./frames.ts";
import { AgentRuntime } from "./runtime.ts";
import { readStanding } from "./standing.ts";
import { GameSim } from "../../sandbox/test/sim/game-sim.ts";
import { World } from "../../sandbox/test/sim/world.ts";
import { ScriptedGui, ScriptedMovement, ScriptedReview } from "./policy/scripted.ts";
import { hourGuiScript, hourMovementScript } from "./sim/hour-script.ts";
import { bootId, observationId, sessionId, text } from "../../sandbox/src/bridge/ids.ts";

/**
 * One real call per service, to prove the wire formats, recorded in a run directory. Nothing more: the Decider costs
 * under $0.001, Sonnet is a few calls. The frame is a saved screenshot. No game runs. Usage: `bun run smoke [haiku|decider|careful-sonnet|careful-haiku|gui|main|main-opus|all]`.
 */
const FRAME = new Uint8Array(readFileSync(join(import.meta.dir, "..", "test", "fixtures", "frame.png")));

const which = process.argv[2] ?? "all";

const resolved = claudeEndpoint();

if (resolved.isErr()) {
	console.error(resolved.error.message);
	process.exit(1);
}

const endpoint = resolved.value;

const recorder = new RunRecorder(runDirectory(REPO_ROOT, "agent-smoke"), "agent-smoke");

const frameSha = recorder.saveFrame(FRAME);

const image = { sha256: frameSha, bytes: FRAME.length };

const readFrame = () => FRAME;

const rows: { service: string; ok: boolean; ms: number; input: number; output: number; cost: string; note: string }[] = [];

const never = new AbortController().signal;

const packet: ControlPacket = { image, ageMs: 80, instruction: "walk to the gold block ahead", instructionRevision: null, input: { running: null, remainingMs: null }, outcomes: [], screen: "game", damage: null, mindActions: [], heightGrid: null, crosshair: null, entities: null };

const LongText = Type.String({ minLength: 401 });

const clipLongText = (_key: string, value: JsonValue): JsonValue => (Value.Check(LongText, value) ? `[${value.length} characters]` : value);

/** A request's JSON with each long string (an image) replaced by its length. */
const redacted = (requestJson: string): JsonValue => JSON.parse(requestJson, clipLongText);

async function haiku(samples: number): Promise<void> {
	const models = createModels();
	models.setProvider(haikuMockProvider({ endpoint, samples }));
	const model = haikuMockModel(endpoint.baseUrl);
	const context = controlContext(packet, FRAME);
	const started = performance.now();
	const result = await models.classify(model, context, { signal: never, timeoutMs: 20_000 });
	const ms = Math.round(performance.now() - started);
	recorder.call({ service: `haiku-mock x${samples}`, request: redacted(JSON.stringify(haikuRequest(model, context))), frame: frameSha, answers: result.answers, stop_reason: result.stopReason, error: result.errorMessage ?? null, usage: result.usage ?? null, latency_ms: ms });
	rows.push({ service: `haiku x${samples}`, ok: result.stopReason === "stop", ms, input: result.usage?.input ?? 0, output: result.usage?.output ?? 0, cost: "$0", note: JSON.stringify(Object.fromEntries(Object.entries(result.answers).map(([id, a]) => [id, a.type === "choice" ? a.choice : a.type === "bool" ? a.probability : a.type]))) });
}

async function decider(): Promise<void> {
	const models = createModels();
	models.setProvider(deciderProvider());
	const model = deciderModel();
	const context = controlContext(packet, FRAME);
	const started = performance.now();
	const result = await models.classify(model, context, { signal: never, timeoutMs: 20_000 });
	const ms = Math.round(performance.now() - started);
	const cost = result.usage?.cost.total ?? 0;
	recorder.call({ service: "decider", request: redacted(JSON.stringify(deciderRequest(model, context))), frame: frameSha, answers: result.answers, stop_reason: result.stopReason, error: result.errorMessage ?? null, usage: result.usage ?? null, latency_ms: ms });
	rows.push({ service: "decider", ok: result.stopReason === "stop" && cost < 0.001, ms, input: result.usage?.input ?? 0, output: result.usage?.output ?? 0, cost: `$${cost.toFixed(6)}`, note: String(result.errorMessage ?? (result.answers.action?.type === "choice" ? result.answers.action.choice : "")) });
}

/** Careful movement's request on one model, and the action it answered. */
async function careful(name: "sonnet" | "haiku", spec: ModelSpec): Promise<void> {
	const started = performance.now();
	const answer = await carefulMovement({ readFrame, endpoint, spec }).propose(packet, never);
	const ms = Math.round(performance.now() - started);
	const parsed = answer.isOk() ? (answer.value.kind === "act" ? describeIntent(answer.value.proposal.intent) : answer.value.kind === "switch" ? `switch to ${answer.value.mode}: ${answer.value.why}` : `hand-back (${answer.value.reason}): ${answer.value.why}`) : answer.error.message;
	recorder.call({ service: `careful-${name}-medium`, request: redacted(JSON.stringify(carefulRequest(spec, packet, FRAME))), frame: frameSha, answer: answer.isOk() ? answer.value : String(answer.error.message), latency_ms: ms });
	const usage = answer.isOk() ? answer.value.usage : null;
	rows.push({ service: `careful ${name} medium`, ok: answer.isOk(), ms, input: usage?.inputTokens ?? 0, output: usage?.outputTokens ?? 0, cost: "unpriced", note: parsed });
}

async function gui(): Promise<void> {
	const guiPacket: GuiPacket = { observation: observationId("o1"), image, ageMs: 80, screenText: 'Screen: inventory "Inventory".\nHealth 20, hunger 20, armor 0, XP level 0.', instruction: "close the inventory", recent: [] };
	const started = performance.now();
	const answer = await sonnetGui({ readFrame, endpoint }).propose(guiPacket, never);
	const ms = Math.round(performance.now() - started);
	recorder.call({ service: "gui-sonnet-low", request: redacted(JSON.stringify(guiRequest(SONNET_LOW, guiPacket, FRAME))), frame: frameSha, answer: answer.isOk() ? answer.value : String(answer.error.message), latency_ms: ms });
	const usage = answer.isOk() ? answer.value.usage : null;
	rows.push({ service: "gui sonnet low", ok: answer.isOk(), ms, input: usage?.inputTokens ?? 0, output: usage?.outputTokens ?? 0, cost: "unpriced", note: answer.isOk() ? answer.value.kind : answer.error.message });
}

/** The mind's conversation on `spec` through the Claude endpoint, as pi-durable runs it: tools, events, the picture. The bridge is the simulator serving a real screenshot. */
async function main(maxTurns: number, spec: ModelSpec): Promise<void> {
	const models = createModels();
	models.setProvider(claudeProvider(endpoint));
	const world = new World();
	const sim = new GameSim({ clock: systemClock, world, framePng: FRAME });
	const store = new FrameStore();
	const read = (i: Parameters<FrameStore["read"]>[0]) => store.read(i).unwrapOr(new Uint8Array());
	const errors: string[] = [];
	const replies: { model: string; latency_ms: number | null; stop_reason: string; error: string | null; thinking_blocks: number; usage: unknown }[] = [];

	const runtime = await AgentRuntime.open({
		port: sim,
		clock: systemClock,
		storage: new MemoryStorage(),
		models,
		model: { provider: CLAUDE_PROVIDER, modelId: spec.id },
		actionMode: "careful",
		instinct: new ScriptedMovement(hourMovementScript(read, DRIVE_CHOICES), { clock: systemClock }),
		movement: new ScriptedMovement(hourMovementScript(read), { clock: systemClock }),
		review: new ScriptedReview(() => ({ kind: "keep", usage: null }), { clock: systemClock }),
		gui: new ScriptedGui(hourGuiScript, { clock: systemClock }),
		analyzer: { features: () => ({ scene: 1, signature: 1, tracking: false }) },
		store,
		session: sessionId("smoke"),
		profile: { name: text("lamo", 60), about: text("A curious character.", 100) },
		standing: readStanding(),
		opening: "",
		processBoot: bootId("smoke-1"),
		onError: (error) => errors.push(String(error)),
		onReply: (message) => replies.push({ model: message.model, latency_ms: message.durationMs ?? null, stop_reason: message.stopReason, error: message.errorMessage ?? null, thinking_blocks: message.content.filter((block) => block.type === "thinking").length, usage: message.usage }),
	});

	void sim.start();
	const started = performance.now();
	const result = await runtime.start();

	if (result.isErr()) throw new Error(result.error.message);
	sim.chat.arrive("alex", "Hello lamo. Please look around and tell me what you see.");
	await runtime.pollChat();

	while (runtime.state.turns.total < maxTurns && performance.now() - started < 90_000) await Bun.sleep(250);
	const ms = Math.round(performance.now() - started);
	const journal = await runtime.controller.journal();
	recorder.call({ service: "mind-conversation", model: spec.id, replies, frame: frameSha, turns: runtime.state.turns.total, requests: runtime.requestLog, said: journal.filter((e) => e.kind === "say").map((e) => (e.kind === "say" ? e.text : "")), tool_events: journal.filter((e) => ["instruction", "direct", "notes"].includes(e.kind)).length, errors, latency_ms: ms });
	const last = runtime.requestLog.at(-1);
	rows.push({ service: `mind ${spec.id} (pi-durable)`, ok: runtime.state.turns.total >= 1 && errors.length === 0 && replies.every((r) => r.error === null), ms, input: runtime.requestLog.reduce((n, r) => n + r.inputTokens, 0), output: runtime.requestLog.reduce((n, r) => n + r.outputTokens, 0), cost: "unpriced", note: `${runtime.state.turns.total} turns, replies ${replies.map((r) => `${r.latency_ms} ms`).join(", ")}, last request ${last?.inputTokens ?? 0} tokens` });
	await runtime.shutdown();
	sim.stop();
}

const steps = new Map<string, () => Promise<void>>([
	["haiku", async () => (await haiku(1), await haiku(3))],
	["decider", decider],
	["careful-sonnet", () => careful("sonnet", SONNET_MEDIUM)],
	["careful-haiku", () => careful("haiku", HAIKU_MEDIUM)],
	["gui", gui],
	["main", () => main(3, SONNET_LOW)],
	["main-opus", () => main(3, OPUS_MEDIUM)],
]);

for (const name of which === "all" ? steps.keys() : [which]) {
	const step = steps.get(name);

	if (step === undefined) throw new Error(`unknown step ${name}`);
	const outcome = await Result.tryPromise(step);

	if (outcome.isErr()) rows.push({ service: name, ok: false, ms: 0, input: 0, output: 0, cost: "-", note: outcome.error.message });
}

recorder.event("smoke_done", { rows });

recorder.end("finished");

console.table(rows);

console.log(`run directory: ${recorder.dir}`);

process.exit(rows.every((r) => r.ok) ? 0 : 1);
