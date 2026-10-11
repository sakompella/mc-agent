import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { type ClassifierAnswer, type ClassifierApi, type ClassifierContext, type ClassifierModel, type ClassifierResult, createModels } from "@earendil-works/pi-ai";
import fc from "fast-check";
import { thinkingFields } from "../src/endpoint.ts";
import { observationId } from "../src/ids.ts";
import { findEvaluatorLeaks } from "./leaks.ts";
import { guiRequest, parseGuiAnswer, sonnetGui } from "../src/policy/gui-sonnet.ts";
import { SONNET_LOW } from "../src/endpoint.ts";
import type { GuiPacket } from "../src/policy/policy.ts";
import { Result } from "better-result";
import { classifierPolicy, controlContext, DEFAULT_HAZARD_THRESHOLD, failureOf, MOVEMENT_QUESTIONS } from "../src/policy/classifier.ts";
import { deciderApiKey, deciderModel, deciderProvider, deciderRequest, envFileValue, normalizeAnswer, stateText } from "../src/policy/decider.ts";
import { haikuMockModel, haikuMockProvider, haikuRequest } from "../src/policy/haiku-mock.ts";
import { type ControlPacket, MOVEMENT_CHOICE_IDS, MOVEMENT_CHOICES } from "../src/policy/policy.ts";
import { HttpError, scrub } from "../src/policy/wire.ts";

const SCREENS = ["game", "inventory"] as const;

const SECRET = "sk-test-SECRET-0123456789";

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
	input: { running: "forward", remainingMs: 200 },
	outcomes: ["forward 500 ms applied", "look left applied"],
	screen: "game",
	heightGrid: null,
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

describe("haiku mock request", () => {
	const request = haikuRequest(haikuMockModel(), FAST_CONTEXT());

	test("thinking is disabled, structured output carries one enum per question, and there is no prefill", () => {
		expect(request.thinking).toEqual({ type: "disabled" });
		expect(request.thinking).toEqual(thinkingFields({ kind: "disabled" }).thinking);
		const { schema } = request.output_config.format;
		expect(request.output_config.format.type).toBe("json_schema");
		expect(schema.properties.action!.enum).toEqual([...MOVEMENT_CHOICE_IDS]);
		expect(schema.properties.hazard!.enum).toEqual(["yes", "no"]);
		expect(schema.required).toEqual(["action", "hazard"]);
		expect(schema.additionalProperties).toBe(false);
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

	test("the control context holds nothing but the intent, the held input and two outcomes (ADR-0001)", () => {
		const context = FAST_CONTEXT();
		expect(Object.keys(context.state).sort()).toEqual(["input_held", "last_outcomes", "objective", "screen"]);
		expect(findEvaluatorLeaks(JSON.stringify(context.state), ["forest", "4242001"])).toEqual([]);
		expect(context.images).toHaveLength(1);
		expect(Object.keys(context.questions)).toEqual(["action", "hazard"]);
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
		const action = choiceAnswer(result.answers.action);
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

	test("null cache counts in the usage are read as zero, and a reply that is not JSON text is malformed", async () => {
		const usage = { input_tokens: 700, output_tokens: 20, cache_creation_input_tokens: null, cache_read_input_tokens: 5 };
		const counted = await classifyWith({}, [json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ action: "stop", hazard: "no" }) }], usage })]);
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
				fc.array(fc.record({ action: fc.constantFrom(...MOVEMENT_CHOICE_IDS), hazard: fc.constantFrom("yes", "no"), screen: fc.constantFrom(...SCREENS) }), { minLength: 1, maxLength: 7 }),
				async (votes) => {
					const { result } = await classifyWith({ samples: votes.length }, votes.map((v) => haikuAnswer(v)));
					const action = choiceAnswer(result.answers.action);
					const shares = Object.values(action.probabilities);
					const top = Math.max(...shares);
					const yes = votes.filter((v) => v.hazard === "yes").length / votes.length;

					return Math.abs(shares.reduce((a, b) => a + b, 0) - 1) < 1e-9 && action.probabilities[action.choice] === top && action.confidence === top && boolAnswer(result.answers.hazard).probability === yes;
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
	const choice = (probabilities: Record<string, number>) => ({ type: "choice", choice: Object.keys(probabilities).join("|"), probabilities, confidence: 0.5 });
	const rest = (top: string, p: number) => Object.fromEntries(MOVEMENT_CHOICE_IDS.map((id) => [id, id === top ? p : (1 - p) / (MOVEMENT_CHOICE_IDS.length - 1)]));
	const screens = (top: string) => Object.fromEntries(SCREENS.map((id) => [id, id === top ? 0.96 : 0.01]));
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
		expect(request.body.questions.action).toMatchObject({ type: "choice", criteria: expect.objectContaining({ "forward-short": expect.any(String), "ask-main": expect.any(String), "not-movement": expect.any(String) }) });
		expect(request.body.questions.hazard).toMatchObject({ type: "choice", criteria: { yes: expect.any(String), no: expect.any(String) } });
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
	test("a service that echoes the key in an error body does not leak it into the message, the DecisionError or a log", async () => {
		const echo = new Response(`invalid key ${SECRET}`, { status: 503 });
		const { fetch } = scriptedFetch([echo]);
		const models = createModels();
		models.setProvider(haikuMockProvider({ apiKey: () => SECRET, fetch }));
		const policy = classifierPolicy({ models, model: haikuMockModel(), readFrame });
		const outcome = await policy.propose(controlPacket(), NEVER);
		expect(outcome.isErr()).toBe(true);
		const message = outcome.isErr() ? outcome.error.message : "";
		expect(outcome.isErr() && outcome.error.why).toBe("transport");
		expect(message).not.toContain(SECRET);
		expect(scrub(`x ${SECRET} y`, SECRET)).toBe("x [redacted] y");
		expect(new HttpError(500, new Headers(), "a".repeat(500)).message.length).toBeLessThan(220);
		const file = join(tmp, "log.json");
		writeFileSync(file, JSON.stringify({ haiku: haikuRequest(haikuMockModel(), FAST_CONTEXT()), decider: deciderRequest(deciderModel(), FAST_CONTEXT()), error: message }));
		expect(readFileSync(file, "utf8")).not.toContain(SECRET);
	});
});

// The movement controller

const answers = (action: string, hazard: number, extra: Partial<ClassifierResult> = {}): ClassifierResult => ({
	api: "x",
	provider: "x",
	model: "x",
	stopReason: "stop",
	timestamp: 0,
	answers: {
		action: { type: "choice", choice: action, probabilities: { [action]: 0.8 }, confidence: 0.8 },
		hazard: { type: "bool", probability: hazard },
	},
	...extra,
});

const policyOver = (result: ClassifierResult | ((context: ClassifierContext) => ClassifierResult), options: { hazardThreshold?: number; askMainHazard?: number; groundCheck?: () => boolean } = {}) => {
	const seen: ClassifierContext[] = [];

	const models = {
		classify: async (_model: ClassifierModel<ClassifierApi>, context: ClassifierContext) => {
			seen.push(context);

			return result instanceof Function ? result(context) : result;
		},
	};

	return { policy: classifierPolicy({ models, model: haikuMockModel(), readFrame, ...options }), seen };
};

const isForward = (intent: { kind: string; direction?: string }) => intent.kind === "move" && intent.direction === "forward";

describe("the movement controller on a classifier", () => {
	test("one classify call per packet, with the fixed questions and the frame in images", async () => {
		const { policy, seen } = policyOver(answers("forward-medium", 0.05));
		await policy.propose(controlPacket(), NEVER);
		expect(seen).toHaveLength(1);
		expect(Object.keys(seen[0]!.questions)).toEqual(["action", "hazard"]);
		expect(seen[0]!.questions).toEqual(MOVEMENT_QUESTIONS);
		expect(seen[0]!.images).toHaveLength(1);
		expect(JSON.stringify(seen[0]!.state)).toContain("Walk toward the open area ahead.");
	});

	test("a low hazard keeps the chosen action and reports its probability", async () => {
		const { policy } = policyOver(answers("forward-medium", 0.05));
		const result = (await policy.propose(controlPacket(), NEVER)).unwrap("result");
		expect(result.kind === "act" && result.proposal.intent).toEqual(MOVEMENT_CHOICES["forward-medium"]);
		expect(result.kind === "act" && result.confidence).toBeCloseTo(0.8);
	});

	test("a hazard above the threshold vetoes a forward action to stop, and a very high one hands back to the main model", async () => {
		const veto = (await policyOver(answers("forward-short", 0.5)).policy.propose(controlPacket(), NEVER)).unwrap("veto");
		expect(veto.kind === "act" && veto.proposal.intent.kind).toBe("stop");
		const ask = (await policyOver(answers("forward-short", 0.95)).policy.propose(controlPacket(), NEVER)).unwrap("ask");
		expect(ask).toMatchObject({ kind: "hand-back", reason: "unsure" });
		const back = (await policyOver(answers("back-short", 0.95)).policy.propose(controlPacket(), NEVER)).unwrap("back");
		expect(back.kind).toBe("act");
	});

	test("the pixel check of the ground ahead vetoes a forward step even when the model sees no hazard, and leaves other moves alone", async () => {
		const options = { groundCheck: () => true };
		const forward = (await policyOver(answers("forward-medium", 0.01), options).policy.propose(controlPacket(), NEVER)).unwrap("forward");
		expect(forward).toMatchObject({ kind: "act", proposal: { intent: { kind: "stop" }, reason: "stop: lava on the ground ahead" } });
		const strafe = (await policyOver(answers("strafe-left-short", 0.01), options).policy.propose(controlPacket(), NEVER)).unwrap("strafe");
		expect(strafe.kind === "act" && strafe.proposal.intent).toEqual(MOVEMENT_CHOICES["strafe-left-short"]);
	});

	test("three vetoed forward steps in a row hand back to the main model, and an allowed step in between starts the count again", async () => {
		const script = [0.5, 0.5, 0.05, 0.5, 0.5, 0.5];
		let call = 0;
		const { policy } = policyOver(() => answers("forward-short", script[call++]!));
		const kinds: string[] = [];

		for (const _ of script) {
			const result = (await policy.propose(controlPacket(), NEVER)).unwrap("step");
			kinds.push(result.kind === "hand-back" ? `back:${result.reason}` : result.proposal.intent.kind);
		}

		expect(kinds).toEqual(["stop", "stop", "move", "stop", "stop", "back:unsure"]);
	});

	test("not-movement hands the screen to the GUI controller, and so does any move on a screen that is not the game", async () => {
		const notMovement = (await policyOver(answers("not-movement", 0.1)).policy.propose(controlPacket(), NEVER)).unwrap("nm");
		expect(notMovement).toMatchObject({ kind: "hand-back", reason: "not-movement" });
		const onMenu = (await policyOver(answers("forward-medium", 0.1)).policy.propose(controlPacket({ screen: "inventory" }), NEVER)).unwrap("menu");
		expect(onMenu).toMatchObject({ kind: "hand-back", reason: "not-movement" });
		const ask = (await policyOver(answers("ask-main", 0.1)).policy.propose(controlPacket(), NEVER)).unwrap("ask");
		expect(ask).toMatchObject({ kind: "hand-back", reason: "unsure" });
	});

	test("usage comes from result.usage with cost.total", async () => {
		const usage = { input: 900, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 904, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.000018 } };
		const { policy } = policyOver(answers("stop", 0.1, { usage }));
		const result = (await policy.propose(controlPacket(), NEVER)).unwrap("usage");
		expect(result.kind === "act" && result.usage).toEqual({ inputTokens: 900, outputTokens: 4, costUsd: 0.000018 });
	});

	test("a failed classify becomes a DecisionError with the cause named", async () => {
		const failing = (errorMessage: string, stopReason: ClassifierResult["stopReason"] = "error") => policyOver({ ...answers("stop", 0), stopReason, errorMessage, answers: {} }).policy.propose(controlPacket(), NEVER);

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
		expect(failureOf({ ...answers("stop", 0), stopReason: "error" }, timeout)).toBe("timeout");
	});

	test("an answer outside the fixed choices is a parse failure", async () => {
		const outcome = await policyOver(answers("fly", 0.1)).policy.propose(controlPacket(), NEVER);
		expect(outcome.isErr() && outcome.error.why).toBe("parse");
	});

	test("whatever the answers, the proposal is one of the fixed choices, and no forward step survives a hazard above the threshold", async () => {
		const choices = fc.constantFrom(...MOVEMENT_CHOICE_IDS);
		await fc.assert(
			fc.asyncProperty(choices, fc.double({ min: 0, max: 1, noNaN: true }), fc.constantFrom("game", "inventory", "container"), async (choice, hazard, screen) => {
				const outcome = await policyOver(answers(choice, hazard)).policy.propose(controlPacket({ screen }), NEVER);

				if (outcome.isErr()) return false;
				const result = outcome.value;

				if (result.kind === "hand-back") return true;
				const intent = result.proposal.intent;
				const known = Object.values(MOVEMENT_CHOICES).some((c) => JSON.stringify(c) === JSON.stringify(intent));

				return known && !(isForward(intent) && hazard > DEFAULT_HAZARD_THRESHOLD);
			}),
		);
	});

	test("the control context holds nothing but the instruction, the screen kind, the held input and two outcomes (ADR-0001)", () => {
		const context = controlContext(controlPacket(), PNG);
		expect(Object.keys(context.state).sort()).toEqual(["input_held", "last_outcomes", "objective", "screen"]);
		expect(JSON.stringify(context.state)).not.toMatch(/hotbar|coordinates|seed/i);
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

	test("anything else is a parse failure, never an action", () => {
		for (const bad of ["close it", '{"action":"drag"}', '{"action":"click","x":2,"y":0}', '{"action":"key","key":"drop"}', '{"action":"done"}', "[1]"]) {
			const parsed = parseGuiAnswer(bad, packet, null);
			expect(parsed.isErr() && parsed.error.why).toBe("parse");
		}
	});

	test("it calls the endpoint with the key in headers only, reports usage, and never puts the key in an error", async () => {
		const { fetch, sent } = scriptedFetch([reply({ action: "key", key: "close_screen" })]);
		const gui = sonnetGui({ readFrame, fetch, apiKey: () => Result.ok(SECRET) });
		const answer = (await gui.propose(packet, NEVER)).unwrap("answer");
		expect(answer.kind === "act" && answer.usage).toEqual({ inputTokens: 800, outputTokens: 30, costUsd: null });
		expect(sent[0]!.url).toBe("http://model-endpoint.example/v1/messages");
		expect(sent[0]!.headers["x-api-key"]).toBe(SECRET);
		expect(JSON.stringify(sent[0]!.body)).not.toContain(SECRET);
		const echo = scriptedFetch([new Response(`bad key ${SECRET}`, { status: 401 })]);
		const failed = await sonnetGui({ readFrame, fetch: echo.fetch, apiKey: () => Result.ok(SECRET) }).propose(packet, NEVER);
		expect(failed.isErr() && failed.error.why).toBe("refused");
		expect(failed.isErr() && failed.error.message).not.toContain(SECRET);
		const down = await sonnetGui({ readFrame, fetch: asFetch(async () => Promise.reject(new TypeError(`connect ECONNREFUSED ${SECRET}`))), apiKey: () => Result.ok(SECRET) }).propose(packet, NEVER);
		expect(down.isErr() && down.error.why).toBe("transport");
		expect(down.isErr() && down.error.message).not.toContain(SECRET);
	});
});
