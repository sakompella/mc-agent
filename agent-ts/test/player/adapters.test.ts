import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClassifierAnswer, type ClassifierContext, type ClassifierResult, createModels } from "@earendil-works/pi-ai";
import fc from "fast-check";
import { type Brain, ModelError, SONNET_5_5_SUMMARIZED, thinkingFields } from "../../src/model.ts";
import { newManifest } from "../../src/manifest.ts";
import { PROMPTS_DIR } from "../../src/prompt.ts";
import { DEFAULT_LOOP } from "../../src/config.ts";
import { RunLog } from "../../src/runlog.ts";
import { instant, type MessageId, type ObservationId } from "../../src/player/ids.ts";
import { buildPacket, type ControlPacket, type DriverPacket, findEvaluatorLeaks, selectMemory } from "../../src/player/packet.ts";
import { parseDecisionReply, scopeOf } from "../../src/player/reply.ts";
import { classifierPolicy, controlContext, DEFAULT_HAZARD_THRESHOLD, FAST_QUESTIONS, failureOf } from "../../src/player/policy/classifier.ts";
import { deciderApiKey, deciderModel, deciderProvider, deciderRequest, envFileValue, normalizeAnswer, stateText } from "../../src/player/policy/decider.ts";
import { DRIVER_EXAMPLES, DRIVER_REPLY_KINDS, DRIVER_SYSTEM_PROMPT } from "../../src/player/policy/driver-prompt.ts";
import { haikuMockModel, haikuMockProvider, haikuRequest } from "../../src/player/policy/haiku-mock.ts";
import { DecisionError, FAST_CHOICE_IDS, FAST_CHOICES, FAST_SCREENS } from "../../src/player/policy/policy.ts";
import { driverRequest, wireSize, sonnetDriver } from "../../src/player/policy/sonnet-driver.ts";
import { HttpError, scrub } from "../../src/player/policy/wire.ts";
import { Rig, t } from "./support.ts";

const SECRET = "sk-test-SECRET-0123456789";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const readFrame = () => PNG;
const NEVER = new AbortController().signal;

const tmp = mkdtempSync(join(tmpdir(), "adapters-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Fakes

type SentRequest = { url: string; headers: Record<string, string>; body: any };
const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, ...init, headers: { "content-type": "application/json", ...init.headers } });

/** A fetch that answers from a script, in order, and keeps what it was sent. */
function scriptedFetch(script: (Response | ((request: SentRequest) => Response))[]) {
	const sent: SentRequest[] = [];
	const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const request = { url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body ?? "{}")) };
		sent.push(request);
		const next = script[Math.min(sent.length - 1, script.length - 1)]!;
		return typeof next === "function" ? next(request) : next.clone();
	}) as typeof globalThis.fetch;
	return { fetch, sent };
}

const virtualSleep = () => {
	const slept: number[] = [];
	return { slept, sleep: async (ms: number) => void slept.push(ms) };
};

const controlPacket = (over: Partial<ControlPacket> = {}): ControlPacket => ({
	kind: "fast",
	basis: { observation: "o1" as ObservationId, activityRevision: 0, safetyRevision: 0, inputCursor: 0, memoryRevision: 0, fence: 0, path: "fast" } as ControlPacket["basis"],
	observation: { id: "o1" as ObservationId, ageMs: 40, screen: "play", image: { sha256: "abc", bytes: PNG.length } },
	intent: { instruction: "Walk toward the open area ahead.", allowed: ["move", "look"] },
	input: { running: "forward", remainingMs: 200 },
	outcomes: ["forward 500 ms applied", "look left applied"],
	...over,
});

const haikuAnswer = (values: Record<string, string>, usage = { input_tokens: 700, output_tokens: 20 }) =>
	json({ id: "msg_1", model: "claude-haiku-5-5", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(values) }], usage });

const FAST_CONTEXT = (): ClassifierContext => controlContext(controlPacket(), PNG);

describe("haiku mock request", () => {
	const request = haikuRequest(haikuMockModel(), FAST_CONTEXT());

	test("thinking is disabled, structured output carries one enum per question, and there is no prefill", () => {
		expect(request.thinking).toEqual({ type: "disabled" });
		expect(request.thinking).toEqual(thinkingFields({ kind: "disabled" }).thinking);
		const { schema } = request.output_config.format;
		expect(request.output_config.format.type).toBe("json_schema");
		expect(schema.properties.action!.enum).toEqual([...FAST_CHOICE_IDS]);
		expect(schema.properties.hazard!.enum).toEqual(["yes", "no"]);
		expect(schema.properties.screen!.enum).toEqual([...FAST_SCREENS]);
		expect(schema.required).toEqual(["action", "hazard", "screen"]);
		expect(schema.additionalProperties).toBe(false);
		expect(request.max_tokens).toBeLessThanOrEqual(256);
		expect(request.messages.map((m) => m.role)).toEqual(["user"]);
		expect(JSON.stringify(request)).not.toMatch(/prefill|stop_sequences/u);
	});

	test("the frame comes first and the text names the intent, the held input and the last outcomes only", () => {
		const [image, body] = request.messages[0]!.content;
		expect(image).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png" } });
		expect(body).toMatchObject({ type: "text" });
		const text = (body as { text: string }).text;
		expect(text).toContain("Walk toward the open area ahead.");
		expect(text).toContain("forward, 200 ms left");
		expect(text).toContain("look left applied");
	});

	test("the control context holds nothing but the intent, the held input and two outcomes (ADR-0001)", () => {
		const context = FAST_CONTEXT();
		expect(Object.keys(context.state).sort()).toEqual(["input_held", "last_outcomes", "objective"]);
		expect(findEvaluatorLeaks(context.state)).toEqual([]);
		expect(context.images).toHaveLength(1);
		expect(Object.keys(context.questions)).toEqual(["action", "hazard", "screen"]);
	});
});

describe("haiku mock service", () => {
	const answer = (action: string, hazard = "no", screen = "play") => haikuAnswer({ action, hazard, screen });
	const classifyWith = async (options: Parameters<typeof haikuMockProvider>[0], script: Parameters<typeof scriptedFetch>[0]) => {
		const { fetch, sent } = scriptedFetch(script);
		const models = createModels();
		models.setProvider(haikuMockProvider({ apiKey: () => SECRET, fetch, ...options }));
		const result = await models.classify(haikuMockModel("http://endpoint.test"), FAST_CONTEXT());
		return { result, sent };
	};

	test("one sample posts to /v1/messages with the key in headers only and maps the answer", async () => {
		const { result, sent } = await classifyWith({}, [answer("forward-short", "yes")]);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.url).toBe("http://endpoint.test/v1/messages");
		expect(sent[0]!.headers["x-api-key"]).toBe(SECRET);
		expect(JSON.stringify(sent[0]!.body)).not.toContain(SECRET);
		expect(result.stopReason).toBe("stop");
		expect(result.answers.action).toMatchObject({ type: "choice", choice: "forward-short", confidence: 1 });
		expect(result.answers.hazard).toEqual({ type: "bool", probability: 1 });
		expect(result.usage).toMatchObject({ input: 700, output: 20, cost: { total: 0 } });
	});

	test("N samples become vote shares, the top share wins, and a bool is the share of yes", async () => {
		const { result, sent } = await classifyWith({ samples: 4 }, [answer("forward-short", "no"), answer("forward-short", "yes"), answer("stop", "yes"), answer("forward-short", "yes")]);
		expect(sent).toHaveLength(4);
		const action = result.answers.action as Extract<ClassifierAnswer, { type: "choice" }>;
		expect(action.choice).toBe("forward-short");
		expect(action.probabilities["forward-short"]).toBe(0.75);
		expect(action.probabilities.stop).toBe(0.25);
		expect(result.answers.hazard).toEqual({ type: "bool", probability: 0.75 });
		expect(result.usage?.input).toBe(2800);
	});

	test("a failed sample is dropped, and all samples failing is an error without the key", async () => {
		const failing = new Response(`bad key ${SECRET}`, { status: 500 });
		const partial = await classifyWith({ samples: 3 }, [answer("stop"), failing, answer("stop")]);
		expect(partial.result.stopReason).toBe("stop");
		expect(partial.result.answers.action).toMatchObject({ choice: "stop", confidence: 1 });
		const none = await classifyWith({ samples: 2 }, [failing]);
		expect(none.result.stopReason).toBe("error");
		expect(none.result.errorMessage).toContain("HTTP 500");
		expect(JSON.stringify(none.result)).not.toContain(SECRET);
	});

	test("an answer outside the enum is malformed", async () => {
		const { result } = await classifyWith({}, [answer("fly")]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("malformed");
	});

	test("latencyMs goes to the injected sleep, so tests keep virtual time", async () => {
		const clock = virtualSleep();
		await classifyWith({ latencyMs: 350, sleep: clock.sleep }, [answer("stop")]);
		expect(clock.slept).toEqual([350]);
		const none = virtualSleep();
		await classifyWith({ sleep: none.sleep }, [answer("stop")]);
		expect(none.slept).toEqual([]);
	});

	test("vote shares sum to one and the choice is one of the top shares", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.record({ action: fc.constantFrom(...FAST_CHOICE_IDS), hazard: fc.constantFrom("yes", "no"), screen: fc.constantFrom(...FAST_SCREENS) }), { minLength: 1, maxLength: 7 }),
				async (votes) => {
					const { result } = await classifyWith({ samples: votes.length }, votes.map((v) => haikuAnswer(v)));
					const action = result.answers.action as Extract<ClassifierAnswer, { type: "choice" }>;
					const shares = Object.values(action.probabilities);
					const top = Math.max(...shares);
					const yes = votes.filter((v) => v.hazard === "yes").length / votes.length;
					return Math.abs(shares.reduce((a, b) => a + b, 0) - 1) < 1e-9 && action.probabilities[action.choice] === top && action.confidence === top && (result.answers.hazard as { probability: number }).probability === yes;
				},
			),
			{ numRuns: 50 },
		);
	});

	test("a missing key is an error result, not a throw", async () => {
		const models = createModels();
		models.setProvider(
			haikuMockProvider({
				apiKey: () => {
					throw new Error("no key file");
				},
			}),
		);
		const result = await models.classify(haikuMockModel(), FAST_CONTEXT());
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("no key file");
	});
});

describe("decider service", () => {
	const choice = (probabilities: Record<string, number>) => ({ type: "choice", choice: Object.keys(probabilities)[0], probabilities, confidence: 0.5 });
	const rest = (top: string, p: number) => Object.fromEntries(FAST_CHOICE_IDS.map((id) => [id, id === top ? p : (1 - p) / (FAST_CHOICE_IDS.length - 1)]));
	const screens = (top: string) => Object.fromEntries(FAST_SCREENS.map((id) => [id, id === top ? 0.96 : 0.01]));
	const good = { action: choice(rest("forward-short", 0.8)), hazard: choice({ yes: 0.1, no: 0.9 }), screen: choice(screens("play")) };
	const usage = { input_tokens: 1225, output_tokens: 3, cost: 0.0000245 };

	const classifyWith = async (script: Parameters<typeof scriptedFetch>[0], clock = virtualSleep()) => {
		const { fetch, sent } = scriptedFetch(script);
		const models = createModels();
		models.setProvider(deciderProvider({ apiKey: () => SECRET, fetch, sleep: clock.sleep }));
		const result = await models.classify(deciderModel(), FAST_CONTEXT());
		return { result, sent, clock };
	};

	test("the body is the pplx wire format: state is an array of text and an image part, criteria are objects", async () => {
		const { result, sent } = await classifyWith([json({ model: "perplexity/pplx-decider-v1.1-27b-20261006", answers: good, usage })]);
		const request = sent[0]!;
		expect(request.url).toBe("https://openrouter.ai/api/alpha/decisions");
		expect(request.headers["user-agent"]).toBe("clef-minecraft-eval/1.0");
		expect(request.headers.authorization).toBe(`Bearer ${SECRET}`);
		expect(request.body.model).toBe("perplexity/pplx-decider-v1.1-27b");
		expect(request.body.state).toHaveLength(2);
		expect(request.body.state[0]).toStartWith("Objective: Walk toward the open area ahead.");
		expect(request.body.state[1]).toEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from(PNG).toString("base64")}` } });
		expect(request.body.questions.action).toMatchObject({ type: "choice", criteria: expect.objectContaining({ "forward-short": expect.any(String), "ask-driver": expect.any(String) }) });
		expect(request.body.questions.hazard).toMatchObject({ type: "choice", criteria: { yes: expect.any(String), no: expect.any(String) } });
		expect(Object.keys(request.body.questions.screen.criteria)).toEqual([...FAST_SCREENS]);
		expect(JSON.stringify(request.body)).not.toContain(SECRET);
		expect(result.answers.hazard).toMatchObject({ type: "bool", probability: expect.closeTo(0.1, 9) });
		expect(result.answers.action).toMatchObject({ choice: "forward-short" });
		expect(result.usage).toMatchObject({ input: 1225, output: 3, cost: { total: 0.0000245 } });
	});

	test("an answer wrapped in `result` and a noul answer are read like normalize_answers reads them", async () => {
		const { result } = await classifyWith([json({ success: true, result: { answers: { ...good, hazard: { type: "noul", noul: 0.7 } }, usage } })]);
		expect(result.stopReason).toBe("stop");
		expect(result.answers.hazard).toMatchObject({ type: "bool", probability: expect.closeTo(0.7, 9) });
	});

	test("probabilities are validated as the Python does, then renormalised", () => {
		const ids = ["yes", "no"];
		const normalised = normalizeAnswer("q", ids, { probabilities: { yes: 0.2005, no: 0.8 } });
		expect(normalised.yes).toBeCloseTo(0.2005 / 1.0005, 12);
		expect(normalised.yes! + normalised.no!).toBeCloseTo(1, 12);
		expect(() => normalizeAnswer("q", ids, { probabilities: { yes: 0.2, no: 0.2 } })).toThrow("do not sum to one");
		expect(() => normalizeAnswer("q", ids, { probabilities: { yes: 1.2, no: -0.2 } })).toThrow("invalid probability");
		expect(() => normalizeAnswer("q", ids, { probabilities: { yes: 0.5, maybe: 0.5 } })).toThrow("choices do not match");
		expect(() => normalizeAnswer("q", ids, { probabilities: { yes: 1 } })).toThrow("choices do not match");
		expect(() => normalizeAnswer("q", ids, { type: "refusal" })).toThrow("refused");
		expect(() => normalizeAnswer("q", ids, undefined)).toThrow("malformed");
	});

	test("malformed answers are an error, and the usage of the billed call is kept", async () => {
		const { result } = await classifyWith([json({ answers: { ...good, hazard: choice({ yes: 0.2, no: 0.2 }) }, usage })]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("malformed");
		expect(result.usage?.input).toBe(1225);
	});

	test("it retries once on 429, 502, 503 or 504 after Retry-After, and no more", async () => {
		const ok = json({ answers: good, usage });
		for (const status of [429, 502, 503, 504]) {
			const { result, sent, clock } = await classifyWith([new Response("busy", { status, headers: { "retry-after": "2" } }), ok]);
			expect(result.stopReason).toBe("stop");
			expect(sent).toHaveLength(2);
			expect(clock.slept).toEqual([2000]);
		}
		const twice = await classifyWith([new Response("busy", { status: 429, headers: { "retry-after": "1" } }), new Response("busy", { status: 503 })]);
		expect(twice.sent).toHaveLength(2);
		expect(twice.result.stopReason).toBe("error");
		expect(twice.result.errorMessage).toContain("HTTP 503");
	});

	test("it does not retry other statuses, a spent quota, or a long wait", async () => {
		for (const response of [new Response("no", { status: 400 }), new Response("no", { status: 500 }), new Response('{"error":"quota_exceeded"}', { status: 429, headers: { "retry-after": "1" } }), new Response("busy", { status: 429, headers: { "retry-after": "60" } })]) {
			const { sent, result } = await classifyWith([response, json({ answers: good, usage })]);
			expect(sent).toHaveLength(1);
			expect(result.stopReason).toBe("error");
		}
	});

	test("the state text is the objective first, then one line for each other field", () => {
		expect(stateText({ objective: "go", input_held: "nothing", last_outcomes: ["a", "b"] })).toBe('Objective: go\nInput held: nothing\nLast outcomes: ["a","b"]');
		expect(deciderRequest(deciderModel(), { state: { objective: "go" }, questions: { ok: { type: "bool", instructions: "?", criteria: { true: "t", false: "f" } } } }).state).toEqual(["Objective: go"]);
	});
});

describe("the Decider key", () => {
	test("the environment wins over the .env file, and the file is parsed like dotenv", () => {
		const file = join(tmp, "env-a");
		writeFileSync(file, `# comment\nOTHER=1\nexport OPENROUTER_API_KEY="${SECRET}"\n`);
		expect(envFileValue(file, "OPENROUTER_API_KEY")).toBe(SECRET);
		expect(envFileValue(file, "MISSING")).toBeUndefined();
		expect(deciderApiKey({}, file)).toBe(SECRET);
		expect(deciderApiKey({ OPENROUTER_API_KEY: "from-env" }, file)).toBe("from-env");
		writeFileSync(join(tmp, "env-b"), "OPENROUTER_API_KEY=plain\n");
		expect(envFileValue(join(tmp, "env-b"), "OPENROUTER_API_KEY")).toBe("plain");
	});

	test("a missing key names the variable and nothing else", () => {
		expect(() => deciderApiKey({}, join(tmp, "absent"))).toThrow("OPENROUTER_API_KEY is not set");
	});
});

describe("secrets", () => {
	test("a service that echoes the key in an error body does not leak it into the message, the DecisionError or the run log", async () => {
		const echo = new Response(`invalid key ${SECRET}`, { status: 503 });
		const { fetch } = scriptedFetch([echo]);
		const models = createModels();
		models.setProvider(haikuMockProvider({ apiKey: () => SECRET, fetch }));
		const policy = classifierPolicy({ models, model: haikuMockModel(), readFrame });
		const error = await policy.propose({ packet: controlPacket(), signal: NEVER }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(DecisionError);
		expect((error as DecisionError).why).toBe("transport");
		expect(String((error as Error).message)).not.toContain(SECRET);
		expect(scrub(`x ${SECRET} y`, SECRET)).toBe("x [redacted] y");
		expect(new HttpError(500, new Headers(), "a".repeat(500)).message.length).toBeLessThan(220);

		const manifest = newManifest({ runId: "r", label: "t", objective: "t", nowMs: 0, repoRoot: tmp, argv: [], spec: SONNET_5_5_SUMMARIZED, prompts: { dir: PROMPTS_DIR, variant: "v01" }, limits: { seconds: 0, maxSteps: 0 }, loop: DEFAULT_LOOP, context: {}, store: null });
		const log = new RunLog(join(tmp, "run"), manifest);
		log.begin(false);
		log.event("requests", {
			haiku: haikuRequest(haikuMockModel(), FAST_CONTEXT()),
			decider: deciderRequest(deciderModel(), FAST_CONTEXT()),
			error: (error as Error).message,
		});
		for (const name of readdirSync(join(tmp, "run"))) if (name.endsWith(".json") || name.endsWith(".jsonl")) expect(readFileSync(join(tmp, "run", name), "utf8")).not.toContain(SECRET);
	});
});

// The fast controller

const answers = (action: string, hazard: number, screen: string, extra: Partial<ClassifierResult> = {}): ClassifierResult => ({
	api: "x",
	provider: "x",
	model: "x",
	stopReason: "stop",
	timestamp: 0,
	answers: {
		action: { type: "choice", choice: action, probabilities: { [action]: 0.8 }, confidence: 0.8 },
		hazard: { type: "bool", probability: hazard },
		screen: { type: "choice", choice: screen, probabilities: { [screen]: 0.9 }, confidence: 0.9 },
	},
	...extra,
});

const policyOver = (result: ClassifierResult | ((context: ClassifierContext) => ClassifierResult), options: { hazardThreshold?: number; askDriverHazard?: number } = {}) => {
	const seen: ClassifierContext[] = [];
	const models = {
		classify: async (_model: unknown, context: ClassifierContext) => {
			seen.push(context);
			return typeof result === "function" ? result(context) : result;
		},
	};
	return { policy: classifierPolicy({ models, model: haikuMockModel(), readFrame, ...options }), seen };
};

const isForward = (intent: unknown) => typeof intent === "object" && intent !== null && (intent as { kind?: string; direction?: string }).kind === "move" && (intent as { direction?: string }).direction === "forward";

describe("classifier policy", () => {
	test("one classify call per packet, with the fixed questions and the frame in images", async () => {
		const { policy, seen } = policyOver(answers("forward-short", 0.1, "play"));
		await policy.propose({ packet: controlPacket(), signal: NEVER });
		expect(seen).toHaveLength(1);
		expect(seen[0]!.questions).toBe(FAST_QUESTIONS);
		expect(seen[0]!.images![0]).toMatchObject({ type: "image", mimeType: "image/png", data: Buffer.from(PNG).toString("base64") });
	});

	test("a low hazard keeps the chosen action and reports its probability", async () => {
		const { policy } = policyOver(answers("forward-medium", 0.1, "play"));
		const result = await policy.propose({ packet: controlPacket(), signal: NEVER });
		expect(result).toMatchObject({ kind: "act", confidence: 0.8, hazard: 0.1, usage: null });
		expect(result.kind === "act" && result.proposal.intent).toEqual(FAST_CHOICES["forward-medium"]);
	});

	test("a hazard above the threshold vetoes a forward action to stop, and very high asks the driver", async () => {
		const veto = await policyOver(answers("forward-short", 0.5, "play")).policy.propose({ packet: controlPacket(), signal: NEVER });
		expect(veto).toMatchObject({ kind: "act", hazard: 0.5, confidence: null });
		expect(veto.kind === "act" && veto.proposal.intent).toEqual({ kind: "stop" });
		const ask = await policyOver(answers("forward-medium", 0.95, "play")).policy.propose({ packet: controlPacket(), signal: NEVER });
		expect(ask.kind).toBe("ask-driver");
		const edge = await policyOver(answers("forward-short", DEFAULT_HAZARD_THRESHOLD, "play")).policy.propose({ packet: controlPacket(), signal: NEVER });
		expect(edge.kind === "act" && edge.proposal.intent).toEqual(FAST_CHOICES["forward-short"]);
	});

	test("the threshold is configurable, and a hazard does not veto a step back or a turn", async () => {
		const strict = await policyOver(answers("forward-short", 0.1, "play"), { hazardThreshold: 0.05 }).policy.propose({ packet: controlPacket(), signal: NEVER });
		expect(strict.kind === "act" && strict.proposal.intent).toEqual({ kind: "stop" });
		for (const choice of ["back-short", "look-left-small", "strafe-left-short", "stop"] as const) {
			const result = await policyOver(answers(choice, 0.9, "play")).policy.propose({ packet: controlPacket(), signal: NEVER });
			expect(result.kind === "act" && result.proposal.intent).toEqual(FAST_CHOICES[choice]);
		}
	});

	test("ask-driver, a changed screen and a move on a menu all go to the driver", async () => {
		const asked = await policyOver(answers("ask-driver", 0, "play")).policy.propose({ packet: controlPacket(), signal: NEVER });
		expect(asked.kind).toBe("ask-driver");
		const changed = await policyOver(answers("forward-short", 0, "death")).policy.propose({ packet: controlPacket(), signal: NEVER });
		expect(changed.kind).toBe("ask-driver");
		const onMenu = controlPacket({ observation: { ...controlPacket().observation, screen: "menu" } });
		const move = await policyOver(answers("forward-short", 0, "menu")).policy.propose({ packet: onMenu, signal: NEVER });
		expect(move.kind).toBe("ask-driver");
		const stay = await policyOver(answers("stop", 0, "menu")).policy.propose({ packet: onMenu, signal: NEVER });
		expect(stay.kind).toBe("act");
	});

	test("usage comes from result.usage with cost.total", async () => {
		const usage = { input: 1225, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 1228, cost: { input: 0.0000245, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0000245 } };
		const result = await policyOver(answers("stop", 0, "play", { usage })).policy.propose({ packet: controlPacket(), signal: NEVER });
		expect(result.usage).toEqual({ inputTokens: 1225, outputTokens: 3, costUsd: 0.0000245 });
	});

	test("a failed classify becomes a DecisionError with the cause named", async () => {
		const failed = (stopReason: "error" | "aborted", errorMessage: string): ClassifierResult => ({ ...answers("stop", 0, "play"), answers: {}, stopReason, errorMessage });
		const why = async (result: ClassifierResult, signal: AbortSignal = NEVER) => ((await policyOver(result).policy.propose({ packet: controlPacket(), signal }).catch((e: unknown) => e)) as DecisionError).why;
		expect(await why(failed("error", "Haiku mock: HTTP 503: busy"))).toBe("transport");
		expect(await why(failed("error", "Decider: HTTP 429: slow down"))).toBe("transport");
		expect(await why(failed("error", "Decider: HTTP 401: bad key"))).toBe("refused");
		expect(await why(failed("error", "Decider: the Decider refused to answer hazard"))).toBe("refused");
		expect(await why(failed("error", "Decider: The operation timed out."))).toBe("timeout");
		expect(await why(failed("error", "Decider: malformed answer for action: choices do not match"))).toBe("parse");
		expect(await why(failed("aborted", "Decider: aborted"))).toBe("aborted");
		const timer = AbortSignal.timeout(0);
		await Bun.sleep(5);
		expect(await why(failed("aborted", "x"), timer)).toBe("timeout");
		const controller = new AbortController();
		controller.abort();
		expect(await why(answers("stop", 0, "play"), controller.signal)).toBe("aborted");
		expect(failureOf(failed("error", "fetch failed"), NEVER)).toBe("transport");
	});

	test("an answer outside the fixed choices is a parse failure", async () => {
		for (const result of [answers("fly", 0, "play"), answers("stop", 0, "lobby"), { ...answers("stop", 0, "play"), answers: {} }]) {
			const error = await policyOver(result).policy.propose({ packet: controlPacket(), signal: NEVER }).catch((e: unknown) => e);
			expect(error).toMatchObject({ name: "DecisionError", why: "parse" });
		}
	});

	test("whatever the answers, the proposal is one of the fixed choices, and no forward step survives a hazard above the threshold", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({ action: fc.constantFrom(...FAST_CHOICE_IDS), hazard: fc.double({ min: 0, max: 1, noNaN: true }), screen: fc.constantFrom(...FAST_SCREENS), shown: fc.constantFrom(...FAST_SCREENS) }),
				async ({ action, hazard, screen, shown }) => {
					const packet = controlPacket({ observation: { ...controlPacket().observation, screen: shown } });
					const result = await policyOver(answers(action, hazard, screen)).policy.propose({ packet, signal: NEVER });
					if (result.kind === "ask-driver") return true;
					const known = Object.values(FAST_CHOICES).some((intent) => JSON.stringify(intent) === JSON.stringify(result.proposal.intent));
					const safe = !isForward(result.proposal.intent) || hazard <= DEFAULT_HAZARD_THRESHOLD;
					return known && safe && screen === shown && action !== "ask-driver";
				},
			),
			{ numRuns: 200 },
		);
	});
});

// The driver

const driverPacket = (): DriverPacket => {
	const rig = new Rig().boot();
	rig.send({ kind: "message", message: { id: "u1" as MessageId, kind: "message", text: t("Please follow me and gather wood by the river"), at: instant(rig.t) } });
	rig.reply(rig.start(), { kind: "say", replyTo: null, text: t("I will keep this in mind."), commitment: { kind: "standing", text: t("follow the owner") }, discharge: [] });
	rig.send({
		kind: "memory-patch",
		expected: rig.state.memory.revision,
		patch: { add: [{ kind: "landmark", text: t("wood stored in the chest by the river"), evidence: [{ kind: "pixels", observation: "o1" as ObservationId, region: "full" }], activity: null, invalidatedBy: [] }], supersede: [] },
		observation: null,
	});
	return buildPacket({ state: rig.state, observation: rig.observation(), memory: selectMemory(rig.state), now: instant(rig.t) });
};

const scripted = (text: string, extra: Record<string, unknown> = {}): Brain => async () => ({ text, usage: { input_tokens: 10, output_tokens: 5 }, response: { status: 200, headers: {}, body: { content: [{ type: "text", text }], ...extra } } });
const throwing = (error: unknown): Brain => async () => {
	throw error;
};

describe("driver prompt", () => {
	const packet = driverPacket();

	test("the packet the examples run against holds the ids they name", () => {
		expect(String(packet.activity?.id)).toBe("a1");
		expect(packet.inbox.map((m) => String(m.id))).toEqual(["u1"]);
		expect(packet.commitments.map((c) => String(c.id))).toEqual(["c1"]);
		expect(packet.memories.map((m) => String(m.id))).toEqual(["m1"]);
	});

	test("every example in the prompt parses with parseDecisionReply against that packet, as its own kind", () => {
		for (const kind of DRIVER_REPLY_KINDS) {
			const parsed = parseDecisionReply(DRIVER_EXAMPLES[kind], scopeOf(packet));
			expect(parsed).toMatchObject({ ok: true, value: { kind } });
			expect(DRIVER_SYSTEM_PROMPT).toContain(DRIVER_EXAMPLES[kind]);
		}
	});

	test("the prompt states the contract: the player role, the loop, the account, evidence and two-step completion", () => {
		for (const needle of ["exactly one JSON object", "candidate-complete", "complete", '"now"', "msg:<id>", "observe", "assess", "not a task executor", '"account"']) expect(DRIVER_SYSTEM_PROMPT).toContain(needle);
	});

	test("any reply kind may carry an account", () => {
		for (const kind of DRIVER_REPLY_KINDS) {
			const withAccount = JSON.stringify({ ...JSON.parse(DRIVER_EXAMPLES[kind]), account: "Doing my own thing by the river." });
			expect(parseDecisionReply(withAccount, scopeOf(packet))).toMatchObject({ ok: true, value: { kind } });
		}
	});
});

describe("sonnet driver", () => {
	const packet = driverPacket();

	test("the request is one user turn with the picture first, the driver prompt, and the model's thinking fields", () => {
		const request = driverRequest(SONNET_5_5_SUMMARIZED, packet, [PNG]);
		expect(request.system).toBe(DRIVER_SYSTEM_PROMPT);
		expect(request).toMatchObject({ model: "claude-sonnet-5-5", thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "medium" } });
		expect(request.messages).toHaveLength(1);
		const [image, body] = request.messages[0]!.content;
		expect(image).toMatchObject({ type: "image", source: { media_type: "image/png", data: Buffer.from(PNG).toString("base64") } });
		expect(body).toMatchObject({ type: "text" });
		expect((body as { text: string }).text).toContain("Please follow me");
	});

	test("every picture goes first, oldest to newest, and the size of the request is reported", async () => {
		const first = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9]);
		const request = driverRequest(SONNET_5_5_SUMMARIZED, packet, [first, PNG]);
		const blocks = request.messages[0]!.content;
		expect(blocks.map((b) => b.type)).toEqual(["image", "image", "text"]);
		expect((blocks[0] as { source: { data: string } }).source.data).toBe(Buffer.from(first).toString("base64"));
		expect((blocks[1] as { source: { data: string } }).source.data).toBe(Buffer.from(PNG).toString("base64"));
		const size = wireSize(request, [first, PNG]);
		expect(size).toEqual({ chars: DRIVER_SYSTEM_PROMPT.length + (blocks[2] as { text: string }).text.length, imageCount: 2, bytes: first.length + PNG.length });

		const sizes: ReturnType<typeof wireSize>[] = [];
		const driver = sonnetDriver({ brain: scripted(DRIVER_EXAMPLES.wait), readFrame, onRequest: (s) => sizes.push(s) });
		expect(driver.lastRequest).toBeNull();
		await driver.decide({ packet, signal: NEVER });
		expect(sizes).toHaveLength(1);
		expect(driver.lastRequest).toEqual(sizes[0] ?? null);
		expect(driver.lastRequest!.imageCount).toBe(packet.images.length);
	});

	test("a valid reply is parsed against the packet's scope", async () => {
		const driver = sonnetDriver({ brain: scripted(DRIVER_EXAMPLES["activity-update"]), readFrame });
		await expect(driver.decide({ packet, signal: NEVER })).resolves.toMatchObject({ kind: "activity-update", activity: "a1" });
	});

	test("a reply that does not parse, or names an unknown id, is a parse failure with the reason", async () => {
		for (const text of ["I will walk forward.", '{"kind":"say","reply_to":"nope","text":"hi"}']) {
			const error = await sonnetDriver({ brain: scripted(text), readFrame }).decide({ packet, signal: NEVER }).catch((e: unknown) => e);
			expect(error).toMatchObject({ name: "DecisionError", why: "parse" });
			expect((error as Error).message.length).toBeGreaterThan(0);
		}
	});

	test("transport, refusal, timeout and abort are told apart", async () => {
		const why = async (brain: Brain, signal: AbortSignal = NEVER) => ((await sonnetDriver({ brain, readFrame }).decide({ packet, signal }).catch((e: unknown) => e)) as DecisionError).why;
		const model = (status: number) => throwing(new ModelError(status, {}, "nope"));
		expect(await why(model(429))).toBe("transport");
		expect(await why(model(529))).toBe("transport");
		expect(await why(model(401))).toBe("refused");
		expect(await why(model(400))).toBe("refused");
		expect(await why(throwing(new TypeError("fetch failed")))).toBe("transport");
		expect(await why(throwing(Object.assign(new Error("x"), { name: "TimeoutError" })))).toBe("timeout");
		expect(await why(throwing(Object.assign(new Error("x"), { name: "AbortError" })))).toBe("aborted");
		expect(await why(scripted("{}", { stop_reason: "refusal" }))).toBe("refused");
		const controller = new AbortController();
		controller.abort();
		let called = false;
		expect(await why(async () => ((called = true), { text: "", usage: {} }), controller.signal)).toBe("aborted");
		expect(called).toBe(false);
		const timer = AbortSignal.timeout(0);
		await Bun.sleep(5);
		expect(await why(throwing(new Error("aborted")), timer)).toBe("timeout");
	});
});
