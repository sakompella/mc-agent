import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { type ClassifierContext, createModels } from "@earendil-works/pi-ai";
import { deciderApiKey, deciderFlashModel, deciderModel, deciderProvider, deciderRequest, envFileValue, mercuryModel, normalizeAnswer, stateText } from "../src/models/decider.ts";
import { HttpError, scrub, serviceNotesOf } from "../src/models/wire.ts";

const SECRET = "sk-test-SECRET-0123456789";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

const ACTIONS = ["forward-short", "look-left", "stop"] as const;

const tmp = mkdtempSync(join(tmpdir(), "decider-"));

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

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

/** A choice among moves and a yes/no question, over one picture. A bool answer is the chance of yes. */
const CONTEXT = (): ClassifierContext => ({
	state: { objective: "Walk toward the open area ahead.", input_held: "nothing" },
	images: [{ type: "image", data: Buffer.from(PNG).toString("base64"), mimeType: "image/png" }],
	questions: {
		action: { type: "choice", instructions: "Which move?", criteria: Object.fromEntries(ACTIONS.map((id) => [id, `Choose ${id}.`])) },
		daytime: { type: "bool", instructions: "Is it daytime?", criteria: { true: "Yes, it is day", false: "No, it is night" } },
	},
});

describe("decider service", () => {
	const choice = (probabilities: Record<string, number>) => ({ type: "choice", choice: Object.keys(probabilities).join("|"), probabilities, confidence: 0.5 });
	const rest = (top: string, p: number) => Object.fromEntries(ACTIONS.map((id) => [id, id === top ? p : (1 - p) / (ACTIONS.length - 1)]));
	const good = { action: choice(rest("forward-short", 0.8)), daytime: choice({ yes: 0.1, no: 0.9 }) };
	const usage = { input_tokens: 1225, output_tokens: 3, cost: 0.0000245 };

	const classifyWith = async (script: Parameters<typeof scriptedFetch>[0], clock = virtualSleep()) => {
		const { fetch, sent } = scriptedFetch(script);
		const models = createModels();
		models.setProvider(deciderProvider({ apiKey: () => SECRET, fetch, sleep: clock.sleep }));
		const result = await models.classify(deciderModel(), CONTEXT());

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
		expect(request.body.questions.action).toMatchObject({ type: "choice", criteria: Object.fromEntries(ACTIONS.map((id) => [id, expect.any(String)])) });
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
		const [decider, mercury] = [await models.classify(deciderModel(), CONTEXT()), await models.classify(mercuryModel(), CONTEXT())];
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
		const [decider, flash] = [await models.classify(deciderModel(), CONTEXT()), await models.classify(deciderFlashModel(), CONTEXT())];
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
	test("a service that echoes the key in an error body does not leak it into the error or the request", async () => {
		const models = createModels();
		const { fetch } = scriptedFetch([new Response(`invalid key ${SECRET}`, { status: 503 })]);
		models.setProvider(deciderProvider({ apiKey: () => SECRET, fetch, sleep: virtualSleep().sleep }));
		const result = await models.classify(deciderModel(), CONTEXT());
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).not.toContain(SECRET);
		expect(JSON.stringify(deciderRequest(deciderModel(), CONTEXT()))).not.toContain(SECRET);
		expect(scrub(`x ${SECRET} y`, SECRET)).toBe("x [redacted] y");
		expect(new HttpError(500, new Headers(), "a".repeat(500)).message.length).toBeLessThan(220);
	});
});
