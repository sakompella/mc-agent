import { expect, test } from "bun:test";
import { helperReadOptions, parseReads } from "../src/helper-reads.ts";
import { programmingBridgePort } from "../src/game.ts";
import { systemClock } from "../src/bridge/clock.ts";
import { PNG } from "pngjs";
import { runIn } from "./support.ts";

test("helper selection is exact, optional and rejects invalid names", () => {
	expect(parseReads(undefined).unwrap()).toEqual([]);
	expect(parseReads("entities,crosshair,heightGrid").unwrap()).toEqual(["entities", "crosshair", "heightGrid"]);
	expect(parseReads("entities,entities").unwrap()).toEqual(["entities"]);

	for (const text of ["", "entities,", "entities,position", "heightgrid", "crosshair, entities"]) expect(parseReads(text).isErr()).toBe(true);
});

test("agent rejects unknown helper names before reading credentials or opening a runtime", async () => {
	const ran = await runIn([process.execPath, "src/cli.ts", "agent", "--reads", "entities,position", "--token-file", "/no-credentials", "look"]);

	expect(ran.code).toBe(1);
	expect(ran.stderr).toContain("--reads takes comma-separated names");
	expect(ran.stderr).not.toContain("bridge token");
});

test("agent helper options enable grid names with the grid", () => {
	expect(helperReadOptions(parseReads("heightGrid").unwrap())).toEqual({ heightGrid: true, gridNames: true, crosshair: false, entities: false });
	expect(helperReadOptions(parseReads(undefined).unwrap()).heightGrid).toBe(false);
});

test("agent grid selection requests names from the bridge", async () => {
	const queries: URL[] = [];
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
					{ turn: "grid lined up with your view", rows: Array.from({ length: 5 }, () => Array(5).fill("0")), names: Array.from({ length: 5 }, () => Array(5).fill("Stone")) },
					{ headers: { "X-Frame-Id": "1" } },
				);

			return new Response("", { status: 404 });
		},
	});

	const port = programmingBridgePort({ ...helperReadOptions(parseReads("heightGrid").unwrap()), baseUrl: bridge.url.toString().replace(/\/$/, ""), token: "test", clock: systemClock });

	try {
		const frame = await port.newestFrame();

		expect(frame.isOk()).toBe(true);
		expect(queries.find((url) => url.pathname === "/height-grid")?.searchParams.get("names")).toBe("1");

		if (frame.isOk()) expect(frame.value?.heightGrid?.names?.[0]?.[0]).toBe("Stone");
	} finally {
		await port.close();
		await bridge.stop(true);
	}
});
