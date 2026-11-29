import { matchJson, type PythonJson } from "@lamo/core/json";
import { parsePython, pythonDumps } from "@lamo/core/python-json";
import { Console, Effect, FileSystem } from "effect";
import { Command, Flag } from "effect/cli";
import { runTool } from "./tool.ts";

const README_INPUT = '{"hold": ["forward"], "hold_ms": 250, "release": [], "tap": ["jump"], "release_all": false, "look": {"yaw_deg": 30.0, "pitch_deg": -10.0}}';

const JSON_TYPE = { "Content-Type": "application/json" };

/** The input in a session envelope naming no held session, so a valid input is refused and nothing moves. */
const envelope = (input: string): string => `{"session":"replay","generation":1,"sequence":1,"commandId":"replay","deadlineMs":1,"input":${input}}`;

interface Case {
	readonly name: string;
	readonly method: "GET" | "POST";
	readonly path: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly body?: string;
}

const get = (name: string, path: string, headers: Readonly<Record<string, string>> = {}): Case => ({ name, method: "GET", path, headers });

const input = (name: string, body: string, headers: Readonly<Record<string, string>> = JSON_TYPE): Case => ({ name, method: "POST", path: "/input", headers, body: envelope(body) });

/** The request cases of mod/README.md. */
export const CASES: ReadonlyArray<Case> = [
	get("health", "/health"),
	get("health no token", "/health", { Authorization: "" }),
	get("health wrong token", "/health", { Authorization: "Bearer wrong" }),
	get("health from a browser", "/health", { Origin: "http://example.com" }),
	{ name: "health POST without json", method: "POST", path: "/health", body: "{}" },
	{ name: "health POST", method: "POST", path: "/health", headers: JSON_TYPE, body: "{}" },
	get("unknown path", "/nope"),
	get("stats", "/stats"),
	get("stats reset GET", "/stats/reset"),
	{ name: "stats reset", method: "POST", path: "/stats/reset", headers: JSON_TYPE, body: "{}" },
	get("frame default", "/frame"),
	get("frame jpeg 640x360", "/frame?format=jpeg&width=640&height=360&quality=85"),
	get("frame png", "/frame?format=png&width=320&height=180"),
	get("frame none", "/frame?format=none&size=source"),
	get("frame none with quality", "/frame?format=none&quality=85"),
	get("frame max size", "/frame?width=1920&height=1080&quality=1"),
	get("frame width 0", "/frame?width=0"),
	get("frame width 1921", "/frame?width=1921"),
	get("frame height 1081", "/frame?height=1081"),
	get("frame quality 101", "/frame?quality=101"),
	get("frame gif", "/frame?format=gif"),
	get("frame unknown option", "/frame?foo=1"),
	get("frame duplicate option", "/frame?width=1&width=2"),
	get("frame option without value", "/frame?width"),
	get("frame non-numeric width", "/frame?width=abc"),
	{ name: "frame POST", method: "POST", path: "/frame", headers: JSON_TYPE, body: "{}" },
	{ name: "input without an envelope", method: "POST", path: "/input", headers: JSON_TYPE, body: README_INPUT },
	input("input README example", README_INPUT),
	input("input empty", "{}"),
	input("input look only", '{"look":{"yaw_deg":-30.0}}'),
	input("input release_all", '{"release_all":true}'),
	input("input text/plain", "{}", { "Content-Type": "text/plain" }),
	input("input unknown name", '{"hold":["fly"]}'),
	input("input wrong case", '{"hold":["Forward"]}'),
	input("input hold_ms 0", '{"hold_ms":0}'),
	input("input hold_ms 5001", '{"hold_ms":5001}'),
	input("input hold_ms fraction", '{"hold_ms":2.5}'),
	input("input unknown field", '{"foo":1}'),
	input("input duplicate field", '{"hold":[],"hold":[]}'),
	input("input null list", '{"hold":null}'),
	input("input release_all string", '{"release_all":"true"}'),
	input("input look NaN", '{"look":{"yaw_deg":NaN}}'),
	input("input look overflow", '{"look":{"pitch_deg":1e999}}'),
	input("input look unknown field", '{"look":{"roll_deg":1}}'),
	input("input not an object", "[]"),
	input("input malformed", '{"hold":[}'),
	input("input trailing content", "{} {}"),
	input("input 33 names", pythonDumps({ tap: Array.from({ length: 33 }, () => "jump") })),
	{ name: "input 8193 bytes", method: "POST", path: "/input", headers: JSON_TYPE, body: `{}${" ".repeat(8191)}` },
];

const typeName = (value: PythonJson): PythonJson =>
	matchJson<PythonJson>(value, {
		null: () => "NoneType",
		boolean: () => "bool",
		number: () => "int",
		bigint: () => "int",
		float: () => "float",
		string: () => "str",
		list: () => "list",
		fields: (fields) => Object.fromEntries(Object.entries(fields).map(([key, each]) => [key, typeName(each)])),
	});

/** One answer with what changes every frame (ids, timings, pixels) dropped: a 200 body of a read is reduced to its keys' types. */
const answer = (url: string, token: string, request: Case) =>
	Effect.promise(async () => {
		const headers = Object.fromEntries(Object.entries({ Authorization: `Bearer ${token}`, ...request.headers }).filter(([, value]) => value !== ""));
		const sent = request.body !== undefined && !("Content-Type" in headers) ? { ...headers, "Content-Type": "application/x-www-form-urlencoded" } : headers;
		const response = await fetch(`${url}${request.path}`, { method: request.method, headers: sent, body: request.body, signal: AbortSignal.timeout(10_000) });
		const raw = Buffer.from(await response.arrayBuffer());
		const contentType = response.headers.get("Content-Type") ?? "";

		const common = {
			status: response.status,
			content_type: contentType,
			cache_control: response.headers.get("Cache-Control"),
			x_headers: [...response.headers.keys()].filter((name) => name.startsWith("x-")).toSorted(),
		};

		if (contentType === "application/json") {
			const parsed = parsePython(raw.toString());
			const kept = response.status !== 200 || request.path.startsWith("/input") || request.path.startsWith("/stats/reset");

			return { ...common, body: kept ? parsed : typeName(parsed) };
		}

		return {
			...common,
			magic: raw.subarray(0, 4).toString("hex"),
			frame_size: [response.headers.get("X-Frame-Width"), response.headers.get("X-Frame-Height")],
			readback_timing: response.headers.get("X-Readback-Timing"),
		};
	});

/** Every case's answer by name, as JSON with one-space indents and sorted keys: two transcripts diff line by line. */
export const transcript = (url: string, token: string) =>
	Effect.gen(function* () {
		const answers: Record<string, PythonJson> = {};

		for (const request of CASES) {
			answers[request.name] = yield* answer(url, token, request);
			yield* Effect.sleep("100 millis");
		}

		return pythonDumps(answers, { indent: 1, sortKeys: true });
	});

if (import.meta.main) {
	const command = Command.make("replay-protocol", { url: Flag.String("url").pipe(Flag.withDefault("http://127.0.0.1:8766")), tokenFile: Flag.String("token-file") }, ({ url, tokenFile }) =>
		Effect.gen(function* () {
			const token = (yield* (yield* FileSystem.FileSystem).readFileString(tokenFile)).trim();

			yield* Console.log(yield* transcript(url, token));
		}),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
