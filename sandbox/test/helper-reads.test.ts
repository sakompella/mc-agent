import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_READS, helperReadOptions } from "../src/helper-reads.ts";
import { parseSandboxRequest } from "../src/protocol.ts";
import { programmingBridgePort } from "../src/game.ts";
import { systemClock } from "../src/bridge/clock.ts";
import { PNG } from "pngjs";
import { runIn } from "./support.ts";

test("agent refuses a spec with an unknown helper read before reading credentials or opening a runtime", async () => {
	const spec = join(mkdtempSync(join(tmpdir(), "helper-reads-")), "spec.json");

	writeFileSync(spec, JSON.stringify({ play: { kind: "free", objective: "look" }, agent: { reads: ["entities", "position"] } }));
	const ran = await runIn([process.execPath, "src/cli.ts", "agent", "--config", spec, "--runs-root", "/no-runs", "--bridge", "http://127.0.0.1:1", "--token-file", "/no-credentials"]);

	expect(ran.code).toBe(1);
	expect(ran.stderr).toContain("reads");
	expect(ran.stderr).not.toContain("bridge token");
});

test("agent helper options enable grid names with the grid, 5 ahead without the own column unless the run asks", () => {
	expect(helperReadOptions(["heightGrid"])).toEqual({
		heightGrid: true,
		gridNames: true,
		gridAhead: 5,
		gridFrom: 1,
		crosshair: false,
		entities: false,
		visibleSurfaces: false,
		itemNames: false,
		screenCues: false,
		subtitles: false,
		coordinates: false,
		around: false,
	});
	expect(helperReadOptions(["heightGrid"], { ahead: 10, ownColumn: true })).toMatchObject({ gridAhead: 10, gridFrom: 0 });
	expect(helperReadOptions([]).heightGrid).toBe(false);
});

test("agent grid selection requests names from the bridge", async () => {
	const queries: URL[] = [];
	const way = Array.from({ length: 3 }, () => ({ ground: "0" }));
	const png = PNG.sync.write(new PNG({ width: 8, height: 8 }));

	const bridge = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			const url = new URL(request.url);

			queries.push(url);

			if (url.pathname === "/control/status") return Response.json({ boot: "test", nowMs: Date.now() });

			if (url.pathname === "/frame") return new Response(png, { headers: { "X-Frame-Id": "1", "X-Captured-At-Ms": String(Date.now()), "X-Age-Ms": "0" } });

			if (url.pathname === "/height-grid")
				return Response.json(
					{
						turn: "grid lined up with your view",
						rows: Array.from({ length: 5 }, () => Array(5).fill("0")),
						names: Array.from({ length: 5 }, () => Array(5).fill("stone")),
						near: { here: { ground: "0" }, forward: way, back: way, left: way, right: way },
					},
					{ headers: { "X-Frame-Id": "1" } },
				);

			return new Response("", { status: 404 });
		},
	});

	const port = programmingBridgePort({ ...helperReadOptions(["heightGrid"]), baseUrl: bridge.url.toString().replace(/\/$/, ""), token: "test", clock: systemClock });

	try {
		const frame = await port.newestFrame();

		expect(frame.isOk()).toBe(true);
		expect(queries.find((url) => url.pathname === "/height-grid")?.searchParams.get("names")).toBe("1");

		if (frame.isOk()) expect(frame.value?.heightGrid?.names?.[0]?.[0]).toBe("stone");
	} finally {
		await port.close();
		await bridge.stop(true);
	}
});

test("observe may ask for every helper read at once", () => {
	expect(parseSandboxRequest(JSON.stringify({ id: "o", kind: "observe", reads: HELPER_READS })).isOk()).toBe(true);
});
