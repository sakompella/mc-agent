import { expect, test } from "bun:test";
import { Effect } from "effect";
import { CASES, transcript } from "../src/replay-protocol.ts";

const fakeBridge = () =>
	Bun.serve({
		port: 0,
		fetch: async (request) => {
			const path = new URL(request.url).pathname;
			const sent = { method: request.method, type: request.headers.get("content-type"), bytes: (await request.text()).length };

			if (request.headers.get("authorization") !== "Bearer token") return new Response('{"error": "unauthorized"}', { status: 401, headers: { "Content-Type": "application/json" } });

			if (path === "/frame") return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0]), { headers: { "Content-Type": "image/png", "X-Frame-Width": "320", "X-Frame-Height": "180" } });

			if (path === "/stats") return new Response('{"frames": 3, "mean_ms": 1.0, "last": null, "by": {"x": "y"}}', { headers: { "Content-Type": "application/json", "X-Lamo-Frame": "1" } });

			return new Response(JSON.stringify(sent), { status: path === "/input" ? 409 : 200, headers: { "Content-Type": "application/json" } });
		},
	});

test("a read's answer keeps only its keys and their types; a refusal, an input and a frame's headers are kept as sent", async () => {
	using server = fakeBridge();
	const answers = JSON.parse(await Effect.runPromise(transcript(`http://127.0.0.1:${server.port}`, "token")));

	expect(Object.keys(answers)).toEqual(CASES.map((each) => each.name).toSorted());
	expect(answers["stats"]).toEqual({
		status: 200,
		content_type: "application/json",
		cache_control: null,
		x_headers: ["x-lamo-frame"],
		body: { by: { x: "str" }, frames: "int", last: "NoneType", mean_ms: "float" },
	});
	expect(answers["health no token"].body).toEqual({ error: "unauthorized" });
	expect(answers["input empty"].body).toMatchObject({ method: "POST", type: "application/json" });
	expect(answers["health POST without json"].body).toEqual({ bytes: "int", method: "str", type: "str" });
	expect(answers["input 8193 bytes"].body).toEqual({ bytes: 8193, method: "POST", type: "application/json" });
	expect(answers["frame png"]).toMatchObject({ magic: "89504e47", frame_size: ["320", "180"], readback_timing: null });
}, 30_000);
