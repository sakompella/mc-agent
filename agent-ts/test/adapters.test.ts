import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { type ClassifierAnswer, type ClassifierApi, type ClassifierContext, type ClassifierModel, type ClassifierResult, createModels } from "@earendil-works/pi-ai";
import fc from "fast-check";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type ClaudeEndpoint, HAIKU_MEDIUM, SONNET_LOW, SONNET_MEDIUM, thinkingFields } from "../src/claude.ts";
import { degrees, MOVE_MS, slotOf } from "../src/domain.ts";
import { CAREFUL_SYSTEM_PROMPT, carefulMovement, carefulRequest, carefulReview, carefulText, parseCarefulAnswer, parseReviewAnswer, REVIEW_SYSTEM_PROMPT } from "../src/policy/careful.ts";
import { observationId } from "../src/ids.ts";
import { findEvaluatorLeaks } from "./leaks.ts";
import { guiRequest, parseGuiAnswer, sonnetGui } from "../src/policy/gui-sonnet.ts";
import type { GuiPacket } from "../src/policy/policy.ts";
import { classifierPolicy, controlContext, failureOf, MOVEMENT_QUESTIONS, resultOf } from "../src/policy/classifier.ts";
import { deciderApiKey, deciderFlashModel, deciderModel, deciderProvider, mercuryModel, deciderRequest, envFileValue, normalizeAnswer, stateText } from "../src/policy/decider.ts";
import { haikuMockModel, haikuMockProvider, haikuRequest } from "../src/policy/haiku-mock.ts";
import { type ChoiceSet, choiceIds, type ControlPacket, INSTINCT_CHOICE_SET, MOVEMENT_CHOICE_CRITERIA, MOVEMENT_CHOICE_IDS, MOVEMENT_CHOICE_SET, MOVEMENT_CHOICES } from "../src/policy/policy.ts";
import { RunRecorder } from "../src/recorder.ts";
import { HttpError, scrub, serviceNotesOf } from "../src/policy/wire.ts";

const SCREENS = ["game", "inventory"] as const;

const SECRET = "sk-test-SECRET-0123456789";

const ENDPOINT: ClaudeEndpoint = { baseUrl: "http://claude.test", apiKey: SECRET };

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

const readFrame = () => PNG;

const NEVER = new AbortController().signal;

const tmp = mkdtempSync(join(tmpdir(), "adapters-"));

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Fakes

type SentRequest = { url: string; headers: Record<string, string>; body: any };

const json = (body: JsonValue, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, ...init, headers: { "content-type": "application/json", ...init.headers } });

/** A function as a `fetch`: Bun's type has a `preconnect` member beside the call. */
const asFetch = (call: (url: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof globalThis.fetch => Object.assign(call, { preconnect: () => undefined });

/** A copy of a response that can be read again. Bun's type of `clone()` is not its type of `Response`, so the copy is built anew. */
const copyOf = async (response: Response): Promise<Response> => new Response(await response.clone().arrayBuffer(), { status: response.status, headers: Object.fromEntries(response.headers.entries()) });

/** A fetch that answers from a script, in order, and keeps what it was sent. */
function scriptedFetch(script: (Response | ((request: SentRequest) => Response))[]) {
	const sent: SentRequest[] = [];

	const fetch = asFetch(async (url, init) => {
		const request = { url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body ?? "{}")) };
		sent.push(request);
		const next = script[Math.min(sent.length - 1, script.length - 1)]!;

		return next instanceof Function ? next(request) : copyOf(next);
	});

	return { fetch, sent };
}

const virtualSleep = () => {
	const slept: number[] = [];

	return { slept, sleep: async (ms: number) => void slept.push(ms) };
};

const controlPacket = (over: Partial<ControlPacket> = {}): ControlPacket => ({
	image: { sha256: "abc", bytes: PNG.length },
	ageMs: 40,
	instruction: "Walk toward the open area ahead.",
	instructionRevision: null,
	input: { running: "forward", remainingMs: 200 },
	outcomes: ["forward 500 ms applied", "look left applied"],
	screen: "game",
	damage: null,
	mindActions: [],
	heightGrid: null,
	crosshair: null,
	entities: null,
	...over,
});

const haikuAnswer = (values: Record<string, string>, usage = { input_tokens: 700, output_tokens: 20 }) =>
	json({ id: "msg_1", model: "claude-haiku-5-5", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(values) }], usage });

const choiceAnswer = (answer: ClassifierAnswer | undefined) => {
	if (answer?.type !== "choice") throw new Error("a choice answer was expected");

	return answer;
};

const boolAnswer = (answer: ClassifierAnswer | undefined) => {
	if (answer?.type !== "bool") throw new Error("a bool answer was expected");

	return answer;
};

const FAST_CONTEXT = (): ClassifierContext => controlContext(controlPacket(), PNG);

/** The movement context with a yes/no question added. The adapters answer any choice and bool questions, and a bool answer is the chance of yes. */
const YES_NO_CONTEXT = (): ClassifierContext => {
	const context = FAST_CONTEXT();

	return { ...context, questions: { ...context.questions, daytime: { type: "bool", instructions: "Is it daytime?", criteria: { true: "Yes, it is day", false: "No, it is night" } } } };
};

describe("haiku mock request", () => {
	const request = haikuRequest(haikuMockModel(ENDPOINT.baseUrl), FAST_CONTEXT());

	test("thinking is disabled, structured output carries one enum per question, and there is no prefill", () => {
		expect(request.thinking).toEqual({ type: "disabled" });
		expect(request.thinking).toEqual(thinkingFields({ kind: "disabled" }).thinking);
		const { schema } = request.output_config.format;
		expect(request.output_config.format.type).toBe("json_schema");
		expect(schema.properties.action!.enum).toEqual([...MOVEMENT_CHOICE_IDS]);
		expect(schema.required).toEqual(["action"]);
		expect(schema.additionalProperties).toBe(false);
		expect(haikuRequest(haikuMockModel(ENDPOINT.baseUrl), YES_NO_CONTEXT()).output_config.format.schema.properties.daytime!.enum).toEqual(["yes", "no"]);
		expect(request.max_tokens).toBeLessThanOrEqual(256);
		expect(request.messages.map((m) => m.role)).toEqual(["user"]);
		expect(JSON.stringify(request)).not.toMatch(/prefill|stop_sequences/u);
	});

	test("the frame comes first and the text names the intent, the held input and the last outcomes only", () => {
		const [image, body] = request.messages[0]!.content;
		expect(image).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png" } });

		if (body?.type !== "text") throw new Error("the picture is followed by the text");
		const { text } = body;
		expect(text).toContain("Walk toward the open area ahead.");
		expect(text).toContain("forward, 200 ms left");
		expect(text).toContain("look left applied");
	});

	test("the control context holds nothing but the intent, the held input and two outcomes (ADR-0030)", () => {
		const context = FAST_CONTEXT();
		expect(Object.keys(context.state).sort()).toEqual(["input_held", "last_outcomes", "objective", "screen"]);
		expect(findEvaluatorLeaks(JSON.stringify(context.state), ["forest", "4242001"])).toEqual([]);
		expect(context.images).toHaveLength(1);
		expect(Object.keys(context.questions)).toEqual(["action"]);
	});
});

describe("haiku mock service", () => {
	const answer = (action: string, daytime = "no", screen = "play") => haikuAnswer({ action, daytime, screen });

	const classifyWith = async (options: Omit<Parameters<typeof haikuMockProvider>[0], "endpoint">, script: Parameters<typeof scriptedFetch>[0]) => {
		const { fetch, sent } = scriptedFetch(script);
		const models = createModels();
		models.setProvider(haikuMockProvider({ endpoint: ENDPOINT, fetch, ...options }));
		const result = await models.classify(haikuMockModel(ENDPOINT.baseUrl), YES_NO_CONTEXT());

		return { result, sent };
	};

	test("one sample posts to /v1/messages with the key in headers only and maps the answer", async () => {
		const { result, sent } = await classifyWith({}, [answer("forward-short", "yes")]);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.url).toBe("http://claude.test/v1/messages");
		expect(sent[0]!.headers["x-api-key"]).toBe(SECRET);
		expect(JSON.stringify(sent[0]!.body)).not.toContain(SECRET);
		expect(result.stopReason).toBe("stop");
		expect(result.answers.action).toMatchObject({ type: "choice", choice: "forward-short", confidence: 1 });
		expect(result.answers.daytime).toEqual({ type: "bool", probability: 1 });
		expect(result.usage).toMatchObject({ input: 700, output: 20, cost: { total: 0 } });
	});

	test("N samples become vote shares, the top share wins, and a bool is the share of yes", async () => {
		const { result, sent } = await classifyWith({ samples: 4 }, [answer("forward-short", "no"), answer("forward-short", "yes"), answer("stop", "yes"), answer("forward-short", "yes")]);
		expect(sent).toHaveLength(4);
		const action = choiceAnswer(result.answers.action);
		expect(action.choice).toBe("forward-short");
		expect(action.probabilities["forward-short"]).toBe(0.75);
		expect(action.probabilities.stop).toBe(0.25);
		expect(result.answers.daytime).toEqual({ type: "bool", probability: 0.75 });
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

	test("null cache counts in the usage are read as zero, and a reply that is not JSON text is malformed", async () => {
		const usage = { input_tokens: 700, output_tokens: 20, cache_creation_input_tokens: null, cache_read_input_tokens: 5 };
		const counted = await classifyWith({}, [json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ action: "stop", daytime: "no" }) }], usage })]);
		expect(counted.result.stopReason).toBe("stop");
		expect(counted.result.usage).toMatchObject({ input: 705, output: 20 });
		const prose = await classifyWith({}, [json({ content: [{ type: "text", text: "go forward" }] })]);
		expect(prose.result.stopReason).toBe("error");
		expect(prose.result.errorMessage).toContain("not JSON");
		const notAReply = await classifyWith({}, [json({ content: "go forward" })]);
		expect(notAReply.result.errorMessage).toContain("malformed response");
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
				fc.array(fc.record({ action: fc.constantFrom(...MOVEMENT_CHOICE_IDS), daytime: fc.constantFrom("yes", "no"), screen: fc.constantFrom(...SCREENS) }), { minLength: 1, maxLength: 7 }),
				async (votes) => {
					const { result } = await classifyWith({ samples: votes.length }, votes.map((v) => haikuAnswer(v)));
					const action = choiceAnswer(result.answers.action);
					const shares = Object.values(action.probabilities);
					const top = Math.max(...shares);
					const yes = votes.filter((v) => v.daytime === "yes").length / votes.length;

					return Math.abs(shares.reduce((a, b) => a + b, 0) - 1) < 1e-9 && action.probabilities[action.choice] === top && action.confidence === top && boolAnswer(result.answers.daytime).probability === yes;
				},
			),
			{ numRuns: 50 },
		);
	});
});

describe("decider service", () => {
	const choice = (probabilities: Record<string, number>) => ({ type: "choice", choice: Object.keys(probabilities).join("|"), probabilities, confidence: 0.5 });
	const rest = (top: string, p: number) => Object.fromEntries(MOVEMENT_CHOICE_IDS.map((id) => [id, id === top ? p : (1 - p) / (MOVEMENT_CHOICE_IDS.length - 1)]));
	const screens = (top: string) => Object.fromEntries(SCREENS.map((id) => [id, id === top ? 0.96 : 0.01]));
	const good = { action: choice(rest("forward-short", 0.8)), daytime: choice({ yes: 0.1, no: 0.9 }), screen: choice(screens("play")) };
	const usage = { input_tokens: 1225, output_tokens: 3, cost: 0.0000245 };

	const classifyWith = async (script: Parameters<typeof scriptedFetch>[0], clock = virtualSleep()) => {
		const { fetch, sent } = scriptedFetch(script);
		const models = createModels();
		models.setProvider(deciderProvider({ apiKey: () => SECRET, fetch, sleep: clock.sleep }));
		const result = await models.classify(deciderModel(), YES_NO_CONTEXT());

		return { result, sent, clock };
	};

	test("the body is the pplx wire format: state is an array of text and an image part, criteria are objects", async () => {
		const { result, sent } = await classifyWith([json({ model: "perplexity/pplx-decider-v1.2-20261016", answers: good, usage })]);
		const request = sent[0]!;
		expect(request.url).toBe("https://openrouter.ai/api/alpha/decisions");
		expect(request.headers["user-agent"]).toBe("clef-minecraft-eval/1.0");
		expect(request.headers.authorization).toBe(`Bearer ${SECRET}`);
		expect(request.body.model).toBe("perplexity/pplx-decider-v1.2-20261016");
		expect(request.body.state).toHaveLength(2);
		expect(request.body.state[0]).toStartWith("Objective: Walk toward the open area ahead.");
		expect(request.body.state[1]).toEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from(PNG).toString("base64")}` } });
		expect(request.body.questions.action).toMatchObject({ type: "choice", criteria: expect.objectContaining({ "forward-short": expect.any(String), "ask-main": expect.any(String), "not-movement": expect.any(String) }) });
		expect(request.body.questions.daytime).toMatchObject({ type: "choice", criteria: { yes: expect.any(String), no: expect.any(String) } });
		expect(JSON.stringify(request.body)).not.toContain(SECRET);
		expect(result.answers.daytime).toMatchObject({ type: "bool", probability: expect.closeTo(0.1, 9) });
		expect(result.answers.action).toMatchObject({ choice: "forward-short" });
		expect(result.usage).toMatchObject({ input: 1225, output: 3, cost: { total: 0.0000245 } });
	});

	test("what the reply says of the call is kept beside the answers: the provider, the model that answered, and each answer's own confidence", async () => {
		const reported = { ...good, action: { ...good.action, confidence: 0.61 } };
		const { result } = await classifyWith([json({ model: "perplexity/pplx-decider-v1.2-20261016", provider: "Perplexity", answers: reported, usage })]);
		expect(result.model).toBe("perplexity/pplx-decider-v1.2-20261016");
		expect(serviceNotesOf(result)).toEqual({ provider: "Perplexity", resolvedModel: "perplexity/pplx-decider-v1.2-20261016", confidence: { action: 0.61, daytime: 0.5 } });
	});

	test("a reply that leaves them out or sends them as something else still classifies, and notes nothing for them", async () => {
		const bare = Object.fromEntries(Object.entries(good).map(([id, { type, choice, probabilities }]) => [id, { type, choice, probabilities }]));

		const bodies: JsonValue[] = [{ answers: bare, usage }, { model: null, provider: 7, answers: { ...bare, action: { ...bare.action, confidence: "high" } }, usage }];

		for (const body of bodies) {
			const { result } = await classifyWith([json(body)]);
			expect(result.stopReason).toBe("stop");
			expect(serviceNotesOf(result)).toEqual({ provider: null, resolvedModel: null, confidence: { action: null, daytime: null } });
		}
	});

	test("Mercury Decide gets the Decider's body with its own model id, through the same endpoint and key", async () => {
		const { fetch, sent } = scriptedFetch([json({ answers: good, usage }), json({ answers: good, usage })]);
		const models = createModels();
		models.setProvider(deciderProvider({ apiKey: () => SECRET, fetch }));
		const [decider, mercury] = [await models.classify(deciderModel(), YES_NO_CONTEXT()), await models.classify(mercuryModel(), YES_NO_CONTEXT())];
		expect(mercury.stopReason).toBe("stop");
		expect(decider.model).toBe("perplexity/pplx-decider-v1.2-20261016");
		expect(mercury.model).toBe("inception/mercury-decide");
		expect(sent[1]!.url).toBe(sent[0]!.url);
		expect(sent[1]!.headers).toEqual(sent[0]!.headers);
		expect(sent[1]!.body).toEqual({ ...sent[0]!.body, model: "inception/mercury-decide" });
	});

	test("Decider Flash gets the Decider's body with its own model id, through the same endpoint and key, and is priced at half when the reply gives no cost", async () => {
		const unbilled = { input_tokens: 1225, output_tokens: 3 };
		const { fetch, sent } = scriptedFetch([json({ answers: good, usage: unbilled }), json({ answers: good, usage: unbilled })]);
		const models = createModels();
		models.setProvider(deciderProvider({ apiKey: () => SECRET, fetch }));
		const [decider, flash] = [await models.classify(deciderModel(), YES_NO_CONTEXT()), await models.classify(deciderFlashModel(), YES_NO_CONTEXT())];
		expect(flash.stopReason).toBe("stop");
		expect(flash.model).toBe("perplexity/pplx-decider-flash-v1.2");
		expect(sent[1]!.url).toBe(sent[0]!.url);
		expect(sent[1]!.headers).toEqual(sent[0]!.headers);
		expect(sent[1]!.body).toEqual({ ...sent[0]!.body, model: "perplexity/pplx-decider-flash-v1.2" });
		expect(decider.usage?.cost.total).toBeCloseTo(0.0000245, 12);
		expect(flash.usage?.cost.total).toBeCloseTo(0.00001225, 12);
	});

	test("an answer wrapped in `result` and a noul answer are read like normalize_answers reads them", async () => {
		const { result } = await classifyWith([json({ success: true, result: { answers: { ...good, daytime: { type: "noul", noul: 0.7 } }, usage } })]);
		expect(result.stopReason).toBe("stop");
		expect(result.answers.daytime).toMatchObject({ type: "bool", probability: expect.closeTo(0.7, 9) });
	});

	test("probabilities are validated as the Python does, then renormalised", () => {
		const ids = ["yes", "no"];
		const normalised = normalizeAnswer("q", ids, { probabilities: { yes: 0.2005, no: 0.8 } }).unwrap("normalised");
		expect(normalised.yes).toBeCloseTo(0.2005 / 1.0005, 12);
		expect(normalised.yes! + normalised.no!).toBeCloseTo(1, 12);
		const failure = (...args: Parameters<typeof normalizeAnswer>) => normalizeAnswer(...args).match({ ok: () => "ok", err: (error) => error.message });
		expect(failure("q", ids, { probabilities: { yes: 0.2, no: 0.2 } })).toContain("do not sum to one");
		expect(failure("q", ids, { probabilities: { yes: 1.2, no: -0.2 } })).toContain("invalid probability");
		expect(failure("q", ids, { probabilities: { yes: 0.5, maybe: 0.5 } })).toContain("choices do not match");
		expect(failure("q", ids, { probabilities: { yes: 1 } })).toContain("choices do not match");
		expect(failure("q", ids, { type: "refusal" })).toContain("refused");
		expect(failure("q", ids, undefined)).toContain("malformed");
	});

	test("a reply that is not an object, or that reports a failure, is an error", async () => {
		const notObject = await classifyWith([json("nope")]);
		expect(notObject.result.errorMessage).toContain("malformed response");
		const failed = await classifyWith([json({ success: false, result: { answers: good, usage } })]);
		expect(failed.result.stopReason).toBe("error");
		expect(failed.result.errorMessage).toContain("reported a failure");
		const noAnswers = await classifyWith([json({ usage })]);
		expect(noAnswers.result.errorMessage).toContain("no answers");
		expect(noAnswers.result.usage?.input).toBe(1225);
	});

	test("malformed answers are an error, and the usage of the billed call is kept", async () => {
		const { result } = await classifyWith([json({ answers: { ...good, daytime: choice({ yes: 0.2, no: 0.2 }) }, usage })]);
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
	test("a service that echoes the key in an error body does not leak it into the message, the DecisionError or a log", async () => {
		const echo = new Response(`invalid key ${SECRET}`, { status: 503 });
		const { fetch } = scriptedFetch([echo]);
		const models = createModels();
		models.setProvider(haikuMockProvider({ endpoint: ENDPOINT, fetch }));
		const policy = classifierPolicy({ models, model: haikuMockModel(ENDPOINT.baseUrl), readFrame });
		const outcome = await policy.propose(controlPacket(), NEVER);
		expect(outcome.isErr()).toBe(true);
		const message = outcome.isErr() ? outcome.error.message : "";
		expect(outcome.isErr() && outcome.error.why).toBe("transport");
		expect(message).not.toContain(SECRET);
		expect(scrub(`x ${SECRET} y`, SECRET)).toBe("x [redacted] y");
		expect(new HttpError(500, new Headers(), "a".repeat(500)).message.length).toBeLessThan(220);
		const file = join(tmp, "log.json");
		writeFileSync(file, JSON.stringify({ haiku: haikuRequest(haikuMockModel(ENDPOINT.baseUrl), FAST_CONTEXT()), decider: deciderRequest(deciderModel(), FAST_CONTEXT()), error: message }));
		expect(readFileSync(file, "utf8")).not.toContain(SECRET);
	});
});

// The movement controller

const answers = (action: string, extra: Partial<ClassifierResult> = {}): ClassifierResult => ({
	api: "x",
	provider: "x",
	model: "x",
	stopReason: "stop",
	timestamp: 0,
	answers: { action: { type: "choice", choice: action, probabilities: { [action]: 0.8 }, confidence: 0.8 } },
	...extra,
});

const policyOver = (result: ClassifierResult | ((context: ClassifierContext) => ClassifierResult), choices?: ChoiceSet) => {
	const seen: ClassifierContext[] = [];

	const models = {
		classify: async (_model: ClassifierModel<ClassifierApi>, context: ClassifierContext) => {
			seen.push(context);

			return result instanceof Function ? result(context) : result;
		},
	};

	return { policy: classifierPolicy({ models, model: haikuMockModel(ENDPOINT.baseUrl), readFrame, choices }), seen };
};

describe("the movement controller on a classifier", () => {
	test("one classify call per packet, with the fixed question and the frame in images", async () => {
		const { policy, seen } = policyOver(answers("forward-medium"));
		await policy.propose(controlPacket(), NEVER);
		expect(seen).toHaveLength(1);
		expect(Object.keys(seen[0]!.questions)).toEqual(["action"]);
		expect(seen[0]!.questions).toEqual(MOVEMENT_QUESTIONS);
		expect(seen[0]!.images).toHaveLength(1);
		expect(JSON.stringify(seen[0]!.state)).toContain("Walk toward the open area ahead.");
	});

	test("the chosen action goes out as it is, with its probability", async () => {
		const { policy } = policyOver(answers("forward-medium"));
		const result = (await policy.propose(controlPacket(), NEVER)).unwrap("result");
		expect(result.kind === "act" && result.proposal.intent).toEqual(MOVEMENT_CHOICES["forward-medium"]);
		expect(result.kind === "act" && result.confidence).toBeCloseTo(0.8);
	});

	test("not-movement hands the screen to the GUI controller, and so does any move on a screen that is not the game", async () => {
		const notMovement = (await policyOver(answers("not-movement")).policy.propose(controlPacket(), NEVER)).unwrap("nm");
		expect(notMovement).toMatchObject({ kind: "hand-back", reason: "not-movement" });
		const onMenu = (await policyOver(answers("forward-medium")).policy.propose(controlPacket({ screen: "inventory" }), NEVER)).unwrap("menu");
		expect(onMenu).toMatchObject({ kind: "hand-back", reason: "not-movement" });
		const ask = (await policyOver(answers("ask-main")).policy.propose(controlPacket(), NEVER)).unwrap("ask");
		expect(ask).toMatchObject({ kind: "hand-back", reason: "unsure" });
	});

	test("usage comes from result.usage with cost.total", async () => {
		const usage = { input: 900, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 904, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.000018 } };
		const { policy } = policyOver(answers("stop", { usage }));
		const result = (await policy.propose(controlPacket(), NEVER)).unwrap("usage");
		expect(result.kind === "act" && result.usage).toEqual({ inputTokens: 900, outputTokens: 4, costUsd: 0.000018 });
	});

	test("a failed classify becomes a DecisionError with the cause named", async () => {
		const failing = (errorMessage: string, stopReason: ClassifierResult["stopReason"] = "error") => policyOver({ ...answers("stop"), stopReason, errorMessage, answers: {} }).policy.propose(controlPacket(), NEVER);

		const why = async (message: string, stop?: ClassifierResult["stopReason"]) => {
			const outcome = await failing(message, stop);

			return outcome.isErr() ? outcome.error.why : "ok";
		};

		expect(await why("Decider error HTTP 400: bad request")).toBe("refused");
		expect(await why("request timed out")).toBe("timeout");
		expect(await why("answers malformed")).toBe("parse");
		expect(await why("connection reset")).toBe("transport");
		expect(await why("aborted", "aborted")).toBe("aborted");
		const timeout = AbortSignal.timeout(1);
		await Bun.sleep(5);
		expect(failureOf({ ...answers("stop"), stopReason: "error" }, timeout)).toBe("timeout");
	});

	test("a failed call that the service billed keeps its tokens and cost, so the run log can record them", async () => {
		const usage = { input: 2100, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 2100, cost: { input: 0.000042, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.000042 } };
		const billed = await policyOver({ ...answers("stop"), stopReason: "error", errorMessage: "Decider: malformed answer for action", answers: {}, usage }).policy.propose(controlPacket(), NEVER);
		const offChoice = await policyOver({ ...answers("fly"), usage }).policy.propose(controlPacket(), NEVER);

		for (const outcome of [billed, offChoice]) expect(outcome.isErr() && outcome.error.usage).toEqual({ inputTokens: 2100, outputTokens: 0, costUsd: 0.000042 });
	});

	test("an answer outside the fixed choices is a parse failure", async () => {
		const outcome = await policyOver(answers("fly")).policy.propose(controlPacket(), NEVER);
		expect(outcome.isErr() && outcome.error.why).toBe("parse");
	});

	test("whatever the answer, the proposal is the chosen action unchanged, or a hand-back for a choice that is not a move or a screen that is not the game", async () => {
		await fc.assert(
			fc.asyncProperty(fc.constantFrom(...MOVEMENT_CHOICE_IDS), fc.constantFrom("game", "inventory", "container"), async (choice, screen) => {
				const outcome = await policyOver(answers(choice)).policy.propose(controlPacket({ screen }), NEVER);

				if (outcome.isErr()) return false;
				const result = outcome.value;
				const handedBack = choice === "not-movement" || choice === "ask-main" || (screen !== "game" && choice !== "stop");

				if (result.kind === "hand-back") return handedBack;
				const chosen = Object.entries(MOVEMENT_CHOICES).find(([id]) => id === choice)?.[1];

				return !handedBack && JSON.stringify(result.proposal.intent) === JSON.stringify(chosen);
			}),
		);
	});

	test("instinct asks the movement question with one more choice, jump-forward right after forward-medium, and reads each answer as a drive, a look, a stop or a hand-back", async () => {
		const expected = {
			"forward-short": "drive forward",
			"forward-medium": "drive forward",
			"jump-forward": "drive forward+jump",
			"back-short": "drive back",
			"strafe-left-short": "drive left",
			"strafe-right-short": "drive right",
			"look-left-small": "look -15",
			"look-right-small": "look 15",
			stop: "stop",
			"not-movement": "hand-back not-movement",
			"ask-main": "hand-back unsure",
		};

		expect(choiceIds(INSTINCT_CHOICE_SET)).toEqual(Object.keys(expected));

		for (const [choice, want] of Object.entries(expected)) {
			const { policy, seen } = policyOver(answers(choice), INSTINCT_CHOICE_SET);
			const outcome = (await policy.propose(controlPacket(), NEVER)).unwrap("answer");
			const intent = outcome.kind === "act" ? outcome.proposal.intent : null;

			const read =
				outcome.kind === "hand-back"
					? `hand-back ${outcome.reason}`
					: intent?.kind === "drive"
						? `drive ${intent.direction}${intent.jump ? "+jump" : ""}`
						: intent?.kind === "look"
							? `look ${intent.yaw}`
							: intent?.kind;

			expect([choice, read]).toEqual([choice, want]);
			expect(seen[0]!.questions.action).toMatchObject({ type: "choice", instructions: MOVEMENT_QUESTIONS.action!.instructions });
		}
	});

	test("jump-forward is asked in the words of the choice and sits right after forward-medium; every other choice keeps its words", async () => {
		const { policy, seen } = policyOver(answers("stop"), INSTINCT_CHOICE_SET);
		await policy.propose(controlPacket(), NEVER);
		const question = seen[0]!.questions.action;

		if (question?.type !== "choice") throw new Error("a choice question was expected");
		const { criteria } = question;
		expect(criteria["jump-forward"]).toBe("Walk straight ahead while jumping, to climb up a step or rise through water");
		const ids = Object.keys(criteria);
		expect(ids[ids.indexOf("forward-medium") + 1]).toBe("jump-forward");
		expect(ids.filter((id) => id !== "jump-forward")).toEqual([...MOVEMENT_CHOICE_IDS]);
		expect(Object.fromEntries(Object.entries(criteria).filter(([id]) => id !== "jump-forward"))).toEqual(MOVEMENT_CHOICE_CRITERIA);
	});

	test("the movement controller does not offer jump-forward, and an answer of it is a parse failure", async () => {
		const { policy, seen } = policyOver(answers("jump-forward"));
		const outcome = await policy.propose(controlPacket(), NEVER);
		expect(outcome.isErr() && outcome.error.why).toBe("parse");
		expect(seen[0]!.questions).toEqual(MOVEMENT_QUESTIONS);
		expect(JSON.stringify(seen[0]!.questions)).not.toContain("jump-forward");
	});

	test("both backends send instinct's choices: the Decider as criteria in order, the Haiku mock as the enum", () => {
		const context = controlContext(controlPacket(), PNG, INSTINCT_CHOICE_SET);
		const ids = choiceIds(INSTINCT_CHOICE_SET);
		expect(Object.keys(deciderRequest(deciderModel(), context).questions.action!.criteria)).toEqual(ids);
		expect(haikuRequest(haikuMockModel(ENDPOINT.baseUrl), context).output_config.format.schema.properties.action!.enum).toEqual(ids);
		expect(controlContext(controlPacket(), PNG).questions).toEqual(MOVEMENT_QUESTIONS);
	});

	test("every choice a set asks, except the two hand-backs, has an intent", () => {
		for (const set of [MOVEMENT_CHOICE_SET, INSTINCT_CHOICE_SET]) {
			const withoutIntent = choiceIds(set).filter((id) => id !== "not-movement" && id !== "ask-main" && set.intents[id] === undefined);
			expect(withoutIntent).toEqual([]);
		}
	});

	test("whatever instinct is answered on the game screen, a drive holds, a look pulses and nothing is a timed move", () => {
		hegel.test((tc) => {
			const choice = tc.draw(gs.sampledFrom(choiceIds(INSTINCT_CHOICE_SET)));
			const result = resultOf(controlPacket(), answers(choice), INSTINCT_CHOICE_SET).unwrap("result");

			if (result.kind === "hand-back") return expect(["not-movement", "ask-main"]).toContain(choice);
			const { intent } = result.proposal;
			expect(intent.kind).not.toBe("move");
			expect(slotOf(intent)).toBe(intent.kind === "look" ? "pulse" : "hold");
			expect(String(result.proposal.reason)).toBe(choice);
		});
	});

	test("with stop handing back, instinct's stop on the game screen hands back and every other answer reads as without it", () => {
		hegel.test((tc) => {
			const choice = tc.draw(gs.sampledFrom(choiceIds(INSTINCT_CHOICE_SET)));
			const screen = tc.draw(gs.sampledFrom(["game", "inventory"] as const));
			const packet = controlPacket({ screen });
			const without = resultOf(packet, answers(choice), INSTINCT_CHOICE_SET).unwrap("result");
			const withStop = resultOf(packet, answers(choice), INSTINCT_CHOICE_SET, true).unwrap("result");

			if (choice === "stop" && screen === "game") return expect(withStop).toMatchObject({ kind: "hand-back", reason: "unsure" });
			expect(withStop).toEqual(without);
		});
	});

	test("the control context holds nothing but the instruction, the screen kind, the held input and two outcomes (ADR-0030)", () => {
		const context = controlContext(controlPacket(), PNG);
		expect(Object.keys(context.state).sort()).toEqual(["input_held", "last_outcomes", "objective", "screen"]);
		expect(JSON.stringify(context.state)).not.toMatch(/hotbar|coordinates|seed/i);
	});
});


describe("the full answer of every instinct call", () => {
	const INSTINCT_IDS = choiceIds(INSTINCT_CHOICE_SET);

	/** A distribution that sums to exactly one in binary, so the service's normalising leaves it as it is. */
	const dyadic = (top: string): Record<string, number> => {
		const rest = INSTINCT_IDS.filter((id) => id !== top);

		const spread = { [top]: 0.5, [rest[0]!]: 0.25, [rest[1]!]: 0.125, [rest[2]!]: 0.125 };

		return Object.fromEntries(INSTINCT_IDS.map((id) => [id, spread[id] ?? 0]));
	};

	const usage = { input_tokens: 1225, output_tokens: 3, cost: 0.0000245 };

	const instinctOver = (script: Parameters<typeof scriptedFetch>[0]) => {
		const { fetch, sent } = scriptedFetch(script);
		const models = createModels();
		models.setProvider(deciderProvider({ apiKey: () => SECRET, fetch }));

		return { policy: classifierPolicy({ models, model: deciderModel(), readFrame, choices: INSTINCT_CHOICE_SET }), sent };
	};

	const reply = (top: string) => json({ model: "perplexity/pplx-decider-v1.2-20261016", provider: "Perplexity", answers: { action: { type: "choice", probabilities: dyadic(top), confidence: 0.66 } }, usage });

	test("the call line has the whole probability vector, the service's confidence, the model that answered and its provider", async () => {
		const { policy } = instinctOver([reply("forward-short")]);
		const result = (await policy.propose(controlPacket(), NEVER)).unwrap("result");
		const file = new RunRecorder(join(tmp, "instinct-run"), "instinct", {});
		file.call({ service: "instinct-decider", result });
		const line = JSON.parse(readFileSync(join(tmp, "instinct-run", "calls.jsonl"), "utf8").trim());
		expect(line.result.answer).toEqual({ probabilities: dyadic("forward-short"), confidence: 0.66, resolvedModel: "perplexity/pplx-decider-v1.2-20261016", provider: "Perplexity" });
		expect(line.result.confidence).toBe(0.5);
	});

	test("a hand-back carries it too", async () => {
		for (const top of ["not-movement", "ask-main"]) {
			const result = (await instinctOver([reply(top)]).policy.propose(controlPacket(), NEVER)).unwrap(top);
			expect(result.kind).toBe("hand-back");
			expect(result.answer).toMatchObject({ probabilities: dyadic(top), provider: "Perplexity" });
		}
	});

	test("the request is the one that was sent before the answer was logged", async () => {
		const { policy, sent } = instinctOver([reply("stop")]);
		await policy.propose(controlPacket(), NEVER);
		expect(sent[0]!.body).toEqual(JSON.parse(JSON.stringify(deciderRequest(deciderModel(), controlContext(controlPacket(), PNG, INSTINCT_CHOICE_SET)))));
	});

	test("a classifier that reports no more than the contract still gives its vector, and null for the rest", async () => {
		const result = (await policyOver(answers("forward-medium")).policy.propose(controlPacket(), NEVER)).unwrap("result");
		expect(result.answer).toEqual({ probabilities: { "forward-medium": 0.8 }, confidence: null, resolvedModel: null, provider: null });
	});

	test("whatever the service answers, the log has its vector and its own confidence, and the probability the action got is the top of that vector", () =>
		hegel.testAsync(async (tc) => {
			const weights = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 1000 }), { minSize: INSTINCT_IDS.length, maxSize: INSTINCT_IDS.length }));
			const confidence = tc.draw(gs.floats({ minValue: 0, maxValue: 1, allowNan: false, allowInfinity: false }));
			const provider = tc.draw(gs.text({ minSize: 1, maxSize: 12 }));
			const total = weights.reduce((sum, w) => sum + w, 0);
			const probabilities = Object.fromEntries(INSTINCT_IDS.map((id, i) => [id, weights[i]! / total]));
			const body = json({ model: "m", provider, answers: { action: { type: "choice", probabilities, confidence } }, usage });
			const result = (await instinctOver([body]).policy.propose(controlPacket(), NEVER)).unwrap("result");
			const { answer } = result;

			expect(answer?.provider).toBe(provider);
			expect(answer?.confidence).toBe(confidence);

			for (const id of INSTINCT_IDS) expect(answer?.probabilities[id]).toBeCloseTo(probabilities[id]!, 9);

			if (result.kind === "act") expect(result.confidence).toBe(Math.max(...Object.values(answer?.probabilities ?? {})));
		}));
});

describe("instinct's request does not show what the mind did directly", () => {
	test("the classifier context, and so the Decider's and the Haiku mock's request bodies, are the same bytes with or without it", () => {
		const told = controlPacket({ mindActions: ["turn the camera 30 degrees: applied by the bridge and ran for its whole time."] });
		const context = controlContext(told, PNG);
		expect(context).toEqual(controlContext(controlPacket(), PNG));
		expect(JSON.stringify(deciderRequest(deciderModel(), context))).toBe(JSON.stringify(deciderRequest(deciderModel(), controlContext(controlPacket(), PNG))));
		expect(JSON.stringify(haikuRequest(haikuMockModel("http://claude.test"), context))).toBe(JSON.stringify(haikuRequest(haikuMockModel("http://claude.test"), controlContext(controlPacket(), PNG))));
	});
});

describe("the GUI controller on Sonnet", () => {
	const packet: GuiPacket = { observation: observationId("o1"), image: { sha256: "abc", bytes: PNG.length }, ageMs: 120, screenText: 'Screen: inventory "Inventory".\nHealth 20, hunger 20, armor 0, XP level 0.', instruction: "put the logs in the chest", recent: ["click at 50%, 40% of the screen"] };
	const reply = (values: JsonValue) => json({ content: [{ type: "text", text: JSON.stringify(values) }], usage: { input_tokens: 800, output_tokens: 30 } });

	test("the request is one bounded turn: the picture first, then the screen text, the instruction and the last actions, at low effort", () => {
		const request = guiRequest(SONNET_LOW, packet, PNG);
		expect(request.model).toBe("claude-sonnet-5-5");
		expect(request.thinking).toEqual({ type: "adaptive" });
		expect(request.output_config).toEqual({ effort: "low" });
		const [image, body] = request.messages[0]!.content;
		expect(image?.type).toBe("image");
		expect(body?.type === "text" && body.text).toContain("put the logs in the chest");
		expect(body?.type === "text" && body.text).toContain("click at 50%, 40%");
		expect(JSON.stringify(request)).not.toMatch(/hotbar contents|coordinates/i);
	});

	test("a click, a key and a done answer become bounded UI inputs and an outcome", () => {
		const click = parseGuiAnswer('{"action":"click","x":0.4,"y":0.6,"button":"right","modifier":"shift"}', packet, null).unwrap("click");
		expect(click.kind === "act" && click.proposal.intent).toMatchObject({ kind: "ui-click", at: { x: 0.4, y: 0.6 }, button: "right", modifier: "shift", screenEvidence: "o1" });
		const key = parseGuiAnswer('{"action":"key","key":"close_screen"}', packet, null).unwrap("key");
		expect(key.kind === "act" && key.proposal.intent).toEqual({ kind: "tap", key: "close_screen" });
		const done = parseGuiAnswer('```json\n{"action":"done","ok":true,"outcome":"closed the inventory"}\n```', packet, null).unwrap("done");
		expect(done).toMatchObject({ kind: "done", ok: true, outcome: "closed the inventory" });
	});

	test("slot clicks preserve the target, button, modifier and frame evidence, and never accept a mixed point target", () => {
		hegel.test((tc) => {
			const slot = tc.draw(gs.integers({ minValue: 0, maxValue: 999 }));
			const button = tc.draw(gs.sampledFrom(["left", "right"] as const));
			const modifier = tc.draw(gs.sampledFrom(["none", "shift"] as const));
			const answer = { action: "click", slot, button, modifier };
			const parsed = parseGuiAnswer(JSON.stringify(answer), packet, null).unwrap("slot click");
			expect(parsed.kind === "act" && parsed.proposal.intent).toEqual({ kind: "ui-click", at: { slot }, button, modifier, screenEvidence: packet.observation });
			expect(parseGuiAnswer(JSON.stringify({ ...answer, x: 0.5, y: 0.5 }), packet, null).isErr()).toBe(true);
		});
	});

	test("slot clicks require a menu index in the supported range", () => {
		hegel.test((tc) => {
			const slot = tc.draw(gs.integers());
			expect(parseGuiAnswer(JSON.stringify({ action: "click", slot }), packet, null).isOk()).toBe(slot >= 0 && slot <= 999);
		});

		for (const slot of [null, "9", 1.5]) expect(parseGuiAnswer(JSON.stringify({ action: "click", slot }), packet, null).isErr()).toBe(true);
	});

	test("anything else is a parse failure, never an action", () => {
		for (const bad of ["close it", '{"action":"drag"}', '{"action":"click","x":2,"y":0}', '{"action":"key","key":"drop"}', '{"action":"done"}', "[1]"]) {
			const parsed = parseGuiAnswer(bad, packet, null);
			expect(parsed.isErr() && parsed.error.why).toBe("parse");
		}
	});

	test("it calls the endpoint with the key in headers only, reports usage, and never puts the key in an error", async () => {
		const { fetch, sent } = scriptedFetch([reply({ action: "key", key: "close_screen" })]);
		const gui = sonnetGui({ readFrame, fetch, endpoint: ENDPOINT });
		const answer = (await gui.propose(packet, NEVER)).unwrap("answer");
		expect(answer.kind === "act" && answer.usage).toEqual({ inputTokens: 800, outputTokens: 30, costUsd: null });
		expect(sent[0]!.url).toBe("http://claude.test/v1/messages");
		expect(sent[0]!.headers["x-api-key"]).toBe(SECRET);
		expect(JSON.stringify(sent[0]!.body)).not.toContain(SECRET);
		const echo = scriptedFetch([new Response(`bad key ${SECRET}`, { status: 401 })]);
		const failed = await sonnetGui({ readFrame, fetch: echo.fetch, endpoint: ENDPOINT }).propose(packet, NEVER);
		expect(failed.isErr() && failed.error.why).toBe("refused");
		expect(failed.isErr() && failed.error.message).not.toContain(SECRET);
		const down = await sonnetGui({ readFrame, fetch: asFetch(async () => Promise.reject(new TypeError(`connect ECONNREFUSED ${SECRET}`))), endpoint: ENDPOINT }).propose(packet, NEVER);
		expect(down.isErr() && down.error.why).toBe("transport");
		expect(down.isErr() && down.error.message).not.toContain(SECRET);
	});
});

describe("the Claude adapters count every input token, cached or not", () => {
	const cached = { input_tokens: 2, cache_read_input_tokens: 1500, cache_creation_input_tokens: 300, output_tokens: 40 };
	const answer = (values: JsonValue) => json({ content: [{ type: "text", text: JSON.stringify(values) }], usage: cached });
	const gui: GuiPacket = { observation: observationId("o1"), image: { sha256: "abc", bytes: PNG.length }, ageMs: 120, screenText: "Screen: inventory", instruction: null, recent: [] };

	test("careful and GUI usage is the uncached input plus the cache reads and writes", async () => {
		const careful = (await carefulMovement({ readFrame, fetch: scriptedFetch([answer({ action: "stop" })]).fetch, endpoint: ENDPOINT }).propose(controlPacket(), NEVER)).unwrap("careful");
		expect(careful.usage).toEqual({ inputTokens: 1802, outputTokens: 40, costUsd: null });
		const menu = (await sonnetGui({ readFrame, fetch: scriptedFetch([answer({ action: "key", key: "close_screen" })]).fetch, endpoint: ENDPOINT }).propose(gui, NEVER)).unwrap("gui");
		expect(menu.usage).toEqual({ inputTokens: 1802, outputTokens: 40, costUsd: null });
	});

	test("a response with no cache fields, or null ones, counts what it has", async () => {
		const bare = json({ content: [{ type: "text", text: '{"action":"stop"}' }], usage: { input_tokens: 900, cache_read_input_tokens: null, output_tokens: 7 } });
		const careful = (await carefulMovement({ readFrame, fetch: scriptedFetch([bare]).fetch, endpoint: ENDPOINT }).propose(controlPacket(), NEVER)).unwrap("careful");
		expect(careful.usage).toEqual({ inputTokens: 900, outputTokens: 7, costUsd: null });
	});
});

describe("careful movement on an ordinary Claude model", () => {
	const reply = (values: JsonValue) => json({ content: [{ type: "thinking", thinking: "the path ahead is open" }, { type: "text", text: JSON.stringify(values) }], usage: { input_tokens: 900, output_tokens: 140 } });

	test("the request is one turn: the picture first, then the packet as text, on Sonnet at medium effort or Haiku at medium effort", () => {
		const packet = controlPacket({ damage: { from: 20, to: 14 }, crosshair: "Crosshair: Stone, about 4 blocks away" });

		for (const [spec, id] of [[SONNET_MEDIUM, "claude-sonnet-5-5"], [HAIKU_MEDIUM, "claude-haiku-5-5"]] as const) {
			const request = carefulRequest(spec, packet, PNG);
			expect(request.model).toBe(id);
			expect(request.thinking.type).toBe("adaptive");
			expect(request.output_config).toEqual({ effort: "medium" });
			expect(request.system).toBe(CAREFUL_SYSTEM_PROMPT);
			const [image, body] = request.messages[0]!.content;
			expect(image?.type).toBe("image");
			const said = body?.type === "text" ? body.text : "";
			expect(said).toContain("Instruction: Walk toward the open area ahead.");
			expect(said).toContain("Held now: forward, 200 ms left");
			expect(said).toContain("1. forward 500 ms applied");
			expect(said).toContain("Health dropped from 20 to 14.");
			expect(said).toContain("Crosshair: Stone, about 4 blocks away");
			expect(said).not.toContain("Height grid");
		}
	});

	test("what the mind did directly is listed with its outcomes, and a packet with none says nothing of it", () => {
		const mind = ["turn the camera 30 degrees: applied by the bridge and ran for its whole time.", "press hotbar-2: applied by the bridge and ran for its whole time."];
		const told = carefulText(controlPacket({ mindActions: mind }));
		expect(told).toContain(`the mind, which gave you the instruction, acted directly:\n1. ${mind[0]}\n2. ${mind[1]}`);
		expect(carefulText(controlPacket())).not.toMatch(/mind/iu);
	});

	test("an outcome the mind's direct actions already list is not listed again under the last outcomes", () => {
		const direct = "turn the camera 30 degrees: applied by the bridge and ran for its whole time.";
		const told = carefulText(controlPacket({ outcomes: ["forward 500 ms applied", direct], mindActions: [direct] }));
		expect(told.split(direct)).toHaveLength(2);
		expect(told).toContain("Last outcomes:\n1. forward 500 ms applied\nScreen:");
	});

	test("the system text names no scene, block, place or person and frames no one as owner or assistant", () => {
		expect(CAREFUL_SYSTEM_PROMPT).not.toMatch(/lava|edge|cliff|wall|gold|tree|careful|danger|safe|owner|assistant|help|user/iu);
	});

	test("a move, a look, a stop and a hand-back become one bounded action each, or the hand-back", () => {
		const move = parseCarefulAnswer('{"action":"move","direction":"left","ms":1000,"jump":true,"sneak":true,"reason":"around the post"}', null).unwrap("move");
		expect(move.kind === "act" && move.proposal.intent).toEqual({ kind: "move", direction: "left", gait: "sneak", jump: true, duration: 1000 });
		const look = parseCarefulAnswer('```json\n{"action":"look","yaw":-45,"pitch":20}\n```', null).unwrap("look");
		expect(look.kind === "act" && look.proposal.intent).toEqual({ kind: "look", yaw: degrees(-45), pitch: degrees(20), overMs: 0 });
		expect(parseCarefulAnswer('{"action":"stop"}', null).unwrap("stop")).toMatchObject({ kind: "act", proposal: { intent: { kind: "stop" } } });
		expect(parseCarefulAnswer('{"action":"hand-back","reason":"not-movement","why":"a chest is open"}', null).unwrap("hand-back")).toMatchObject({ kind: "hand-back", reason: "not-movement", why: "a chest is open" });
	});

	test("a cruise answer hands the instruction to instinct and carries why; without why it is a parse failure", () => {
		const answer = parseCarefulAnswer('{"action":"cruise","why":"the way ahead is open and straight"}', null).unwrap("cruise");
		expect(answer).toMatchObject({ kind: "switch", mode: "cruise", why: "the way ahead is open and straight", usage: null });

		for (const bad of ['{"action":"cruise"}', '{"action":"cruise","why":""}', '{"action":"careful","why":"x"}']) {
			const parsed = parseCarefulAnswer(bad, null);
			expect(parsed.isErr() && parsed.error.why).toBe("parse");
		}
	});

	test("the system text offers the cruise answer in general words: instinct keeps you moving and updates the direction often, and you may take over again", () => {
		expect(CAREFUL_SYSTEM_PROMPT).toContain('{"action":"cruise","why":');
		expect(CAREFUL_SYSTEM_PROMPT).toMatch(/instinct, a fast model/iu);
		expect(CAREFUL_SYSTEM_PROMPT).toMatch(/updates the direction often/iu);
		expect(CAREFUL_SYSTEM_PROMPT).toMatch(/take over again/iu);
	});

	test("a cruise answer from the endpoint comes back as a switch with its usage", async () => {
		const { fetch } = scriptedFetch([reply({ action: "cruise", why: "steady walking fits" })]);
		const answer = (await carefulMovement({ readFrame, fetch, endpoint: ENDPOINT }).propose(controlPacket(), NEVER)).unwrap("answer");
		expect(answer).toMatchObject({ kind: "switch", mode: "cruise", why: "steady walking fits", usage: { inputTokens: 900, outputTokens: 140 } });
	});

	test("any move duration outside the fixed set, any angle beyond 90 degrees and any other shape is a parse failure, never an action", () => {
		hegel.test((tc) => {
			const ms = tc.draw(gs.integers({ minValue: 0, maxValue: 5000 }));
			const yaw = tc.draw(gs.integers({ minValue: -400, maxValue: 400 }));
			const move = parseCarefulAnswer(JSON.stringify({ action: "move", direction: "forward", ms }), null);
			const look = parseCarefulAnswer(JSON.stringify({ action: "look", yaw, pitch: 0 }), null);
			expect(move.isOk()).toBe(MOVE_MS.some((allowed) => allowed === ms));
			expect(look.isOk()).toBe(Math.abs(yaw) <= 90);

			if (move.isErr()) expect(move.error.why).toBe("parse");
		});

		for (const bad of ["walk", '{"action":"drive","direction":"forward"}', '{"action":"move","direction":"up","ms":500}', '{"action":"hand-back","reason":"bored","why":"x"}', "[1]"]) expect(parseCarefulAnswer(bad, null).isErr()).toBe(true);
	});

	test("it calls the endpoint with the key in headers only, reports usage, and never puts the key in an error", async () => {
		const { fetch, sent } = scriptedFetch([reply({ action: "move", direction: "forward", ms: 500 })]);
		const answer = (await carefulMovement({ readFrame, fetch, endpoint: ENDPOINT, spec: HAIKU_MEDIUM }).propose(controlPacket(), NEVER)).unwrap("answer");
		expect(answer).toMatchObject({ kind: "act", usage: { inputTokens: 900, outputTokens: 140, costUsd: null } });
		expect(sent[0]!.url).toBe("http://claude.test/v1/messages");
		expect(sent[0]!.headers["x-api-key"]).toBe(SECRET);
		expect(sent[0]!.body.model).toBe("claude-haiku-5-5");
		expect(JSON.stringify(sent[0]!.body)).not.toContain(SECRET);
		const echo = scriptedFetch([new Response(`bad key ${SECRET}`, { status: 401 })]);
		const refused = await carefulMovement({ readFrame, fetch: echo.fetch, endpoint: ENDPOINT }).propose(controlPacket(), NEVER);
		expect(refused.isErr() && refused.error.why).toBe("refused");
		expect(refused.isErr() && refused.error.message).not.toContain(SECRET);
		const down = await carefulMovement({ readFrame, fetch: asFetch(async () => Promise.reject(new TypeError(`connect ECONNREFUSED ${SECRET}`))), endpoint: ENDPOINT }).propose(controlPacket(), NEVER);
		expect(down.isErr() && down.error.why).toBe("transport");
		expect(down.isErr() && down.error.message).not.toContain(SECRET);
	});
});

describe("movement's review on an ordinary Claude model", () => {
	const reply = (values: JsonValue) => json({ content: [{ type: "thinking", thinking: "the walk looks steady" }, { type: "text", text: JSON.stringify(values) }], usage: { input_tokens: 900, output_tokens: 140 } });

	test("the request is careful movement's: the same picture and packet text, the same model and effort, under the review's own system text", () => {
		const packet = controlPacket({ crosshair: "Crosshair: Stone, about 4 blocks away" });
		const careful = carefulRequest(SONNET_MEDIUM, packet, PNG);
		const review = carefulRequest(SONNET_MEDIUM, packet, PNG, REVIEW_SYSTEM_PROMPT);
		expect(review.system).toBe(REVIEW_SYSTEM_PROMPT);
		expect(review.system).not.toBe(careful.system);
		expect({ ...review, system: "" }).toEqual({ ...careful, system: "" });
	});

	test("the system text offers two answers and no input, in general words", () => {
		expect(REVIEW_SYSTEM_PROMPT).toContain('{"action":"keep"}');
		expect(REVIEW_SYSTEM_PROMPT).toContain('{"action":"take-over","why":');
		expect(REVIEW_SYSTEM_PROMPT).not.toMatch(/lava|edge|cliff|wall|gold|tree|careful|danger|safe|owner|assistant|help|user|"action":"(move|look|stop|cruise)"/iu);
	});

	test("keep and take-over are the only answers; take-over carries why; anything else is a parse failure, never an input", () => {
		expect(parseReviewAnswer('{"action":"keep"}', null).unwrap("keep")).toMatchObject({ kind: "keep", usage: null });
		expect(parseReviewAnswer('```json\n{"action":"take-over","why":"the walk is going in circles"}\n```', null).unwrap("take over")).toMatchObject({ kind: "switch", mode: "careful", why: "the walk is going in circles" });

		for (const bad of ["keep", '{"action":"take-over"}', '{"action":"take-over","why":""}', '{"action":"move","direction":"forward","ms":500}', '{"action":"stop"}', '{"action":"cruise","why":"x"}', '{"action":"careful","why":"x"}', "[1]"]) {
			const parsed = parseReviewAnswer(bad, null);
			expect(parsed.isErr() && parsed.error.why).toBe("parse");
		}
	});

	test("it calls the endpoint like careful movement does, reports usage, and never puts the key in an error", async () => {
		const { fetch, sent } = scriptedFetch([reply({ action: "take-over", why: "the walk is going in circles" })]);
		const answer = (await carefulReview({ readFrame, fetch, endpoint: ENDPOINT, spec: HAIKU_MEDIUM }).review(controlPacket(), NEVER)).unwrap("answer");
		expect(answer).toMatchObject({ kind: "switch", mode: "careful", usage: { inputTokens: 900, outputTokens: 140, costUsd: null } });
		expect(sent[0]!.url).toBe("http://claude.test/v1/messages");
		expect(sent[0]!.headers["x-api-key"]).toBe(SECRET);
		expect(sent[0]!.body.model).toBe("claude-haiku-5-5");
		expect(sent[0]!.body.system).toBe(REVIEW_SYSTEM_PROMPT);
		expect(JSON.stringify(sent[0]!.body)).not.toContain(SECRET);
		const echo = scriptedFetch([new Response(`bad key ${SECRET}`, { status: 401 })]);
		const refused = await carefulReview({ readFrame, fetch: echo.fetch, endpoint: ENDPOINT }).review(controlPacket(), NEVER);
		expect(refused.isErr() && refused.error.why).toBe("refused");
		expect(refused.isErr() && refused.error.message).not.toContain(SECRET);
	});
});
