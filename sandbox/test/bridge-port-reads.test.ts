import { describe, expect, test } from "bun:test";
import type { HeightGrid } from "../src/bridge/height-grid.ts";
import type { ReadRefusal } from "../src/bridge/frame-reads.ts";
import { MOD_GRID, FakeBridge, portOf } from "./fake-bridge.ts";

describe("BridgePort's frame reads over the current bridge", () => {
	test("with the height grid off, GET /height-grid is never asked and frames carry none", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		const port = portOf(bridge);
		(await port.capabilities()).unwrap("caps");
		expect((await port.newestFrame()).unwrap("frame")?.heightGrid).toBeNull();
		expect(bridge.paths).not.toContain("/height-grid");
		bridge.stop();
	});

	test("warming a cold lease gives the first picture its own grid", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		bridge.height.cold = true;
		const port = portOf(bridge, { heightGrid: true });
		await port.warmReads();
		expect(bridge.paths[0]).toBe("/height-grid");
		expect((await port.newestFrame()).unwrap("first picture")?.heightGrid).toEqual(MOD_GRID);
		bridge.stop();
	});

	test("warming is a no-op when off and stops at an absent endpoint", async () => {
		const bridge = new FakeBridge();
		await portOf(bridge).warmReads();
		expect(bridge.paths).toEqual([]);
		const port = portOf(bridge, { heightGrid: true });
		await port.warmReads();
		expect(bridge.paths).toEqual(["/height-grid"]);
		bridge.height.body = MOD_GRID;
		expect((await port.newestFrame()).unwrap("old mod")?.heightGrid).toBeNull();
		bridge.stop();
	});

	test("with the height grid on, each frame carries the mod's grid of that frame; none for it, another frame's, a bad body or no endpoint leave it out and the frame still comes", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		const port = portOf(bridge, { heightGrid: true });
		expect((await port.newestFrame()).unwrap("frame")?.heightGrid).toEqual(MOD_GRID);
		bridge.height.body = 503;
		bridge.frameId++;
		expect((await port.newestFrame()).unwrap("503")).toMatchObject({ ref: { seq: 8 }, heightGrid: null });
		bridge.height.body = { ...MOD_GRID, block: "lava" };
		expect((await port.newestFrame()).unwrap("extra key")?.heightGrid).toBeNull();
		bridge.height.body = MOD_GRID;
		bridge.height.frame = "6";
		expect((await port.newestFrame()).unwrap("another frame's grid")?.heightGrid).toBeNull();
		bridge.height.frame = null;
		bridge.height.body = 404;
		expect((await port.newestFrame()).unwrap("404")?.heightGrid).toBeNull();
		const asked = bridge.paths.filter((p) => p === "/height-grid").length;
		bridge.height.body = MOD_GRID;
		expect((await port.newestFrame()).unwrap("after 404")?.heightGrid).toBeNull();
		expect(bridge.paths.filter((p) => p === "/height-grid").length).toBe(asked);
		bridge.stop();
	});

	test("a grid reaching K blocks ahead is asked with ahead=K after names=1, 5 is asked as before, and the grid's text says how many cells the body has", async () => {
		const wide = (width: number) => ({ turn: MOD_GRID.turn, near: MOD_GRID.near, rows: MOD_GRID.rows.map((row) => Array.from({ length: width }, (_, i) => row[i % row.length] ?? "?")) });
		const wideNamed = (width: number) => ({ ...wide(width), names: MOD_GRID.rows.map(() => Array.from({ length: width }, () => "grass_block")) });

		const bridge = new FakeBridge();
		bridge.height.body = wide(8);
		const port = portOf(bridge, { heightGrid: true, gridAhead: 8 });
		expect((await port.newestFrame()).unwrap("ahead 8")?.heightGrid).toEqual(wide(8));
		expect(bridge.height.queries.at(-1)).toBe("?frame=7&ahead=8&near=1");
		bridge.height.body = wideNamed(8);
		expect((await portOf(bridge, { heightGrid: true, gridNames: true, gridAhead: 8 }).newestFrame()).unwrap("names, ahead 8")?.heightGrid).toEqual(wideNamed(8));
		expect(bridge.height.queries.at(-1)).toBe("?frame=7&names=1&ahead=8&near=1");
		bridge.height.body = MOD_GRID;

		for (const reads of [{ heightGrid: true }, { heightGrid: true, gridAhead: 5 as const }]) {
			expect((await portOf(bridge, reads).newestFrame()).unwrap("no ahead")?.heightGrid).toEqual(MOD_GRID);
			expect(bridge.height.queries.at(-1)).toBe("?frame=7&near=1");
		}

		const asked = portOf(bridge, { heightGrid: true, gridAhead: 8 });
		expect((await asked.newestFrame()).unwrap("a body narrower than asked")?.heightGrid).toEqual(MOD_GRID);
		bridge.height.body = wide(9);
		bridge.frameId++;
		expect((await asked.newestFrame()).unwrap("more than asked")?.heightGrid).toBeNull();
		bridge.height.body = wide(8);
		expect((await portOf(bridge, { heightGrid: true }).newestFrame()).unwrap("ahead not asked")?.heightGrid).toBeNull();
		bridge.stop();
	});

	test("own-column reads keep names, ahead and frame identity, with unchanged default queries", async () => {
		const bridge = new FakeBridge();

		try {
			for (const ahead of [5, 10] as const)
				for (const names of [false, true]) {
					const rows = MOD_GRID.rows.map((row) => ["?", ...Array.from({ length: ahead }, (_, j) => row[j % row.length] ?? "?")]);
					const own: HeightGrid = { turn: MOD_GRID.turn, rows, from: 0, near: MOD_GRID.near };

					if (names) own.names = rows.map((row) => row.map(() => "stone"));
					bridge.height.body = own;
					const port = portOf(bridge, { heightGrid: true, gridNames: names, gridAhead: ahead, gridFrom: 0 });
					expect((await port.newestFrame()).unwrap("own frame")?.heightGrid).toEqual(own);
					expect(bridge.height.queries.at(-1)).toBe(`?frame=7${names ? "&names=1" : ""}${ahead === 10 ? "&ahead=10" : ""}&from=0&near=1`);
					bridge.height.frame = "6";
					bridge.frameId = 8;
					expect((await port.newestFrame()).unwrap("wrong frame")?.heightGrid).toBeNull();
					bridge.height.frame = null;
					bridge.frameId = 7;
				}

			bridge.height.body = MOD_GRID;

			for (const gridFrom of [undefined, 1] as const) {
				expect((await portOf(bridge, { heightGrid: true, gridFrom }).newestFrame()).unwrap("default frame")?.heightGrid).toEqual(MOD_GRID);
				expect(bridge.height.queries.at(-1)).toBe("?frame=7&near=1");
			}

			bridge.height.refuses = "from";
			const refusals: ReadRefusal[] = [];
			const port = portOf(bridge, { heightGrid: true, gridFrom: 0, onRefusedRead: (r) => refusals.push(r) });
			await port.newestFrame();
			const count = bridge.height.queries.length;
			await port.newestFrame();
			expect(bridge.height.queries).toHaveLength(count);
			expect(refusals).toEqual([{ path: "/height-grid", query: "?frame=7&from=0&near=1", status: 400 }]);
		} finally {
			bridge.stop();
		}
	});

	test("a mod that refuses the query with 400 is told once to the run, and the read is not asked again", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		bridge.height.refuses = "ahead";
		const refusals: ReadRefusal[] = [];
		const port = portOf(bridge, { heightGrid: true, gridAhead: 8, onRefusedRead: (refusal) => refusals.push(refusal) });
		await port.warmReads();
		expect((await port.newestFrame()).unwrap("refused")?.heightGrid).toBeNull();
		expect((await port.newestFrame()).unwrap("refused again")?.heightGrid).toBeNull();
		expect(refusals).toEqual([{ path: "/height-grid", query: "?frame=0&ahead=8&near=1", status: 400 }]);
		expect(bridge.height.queries).toEqual(["?frame=0&ahead=8&near=1"]);
		bridge.stop();
	});

	test("a read refused with 400 does not stop the other reads, and a refusal nobody listens for is no error", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		bridge.height.refuses = "frame";
		bridge.crosshair.body = { name: null };
		const port = portOf(bridge, { heightGrid: true, crosshair: true });
		const frame = (await port.newestFrame()).unwrap("frame");
		expect(frame?.heightGrid).toBeNull();
		expect(frame?.crosshair).toEqual({ kind: "nothing" });
		bridge.stop();
	});

	test("with names off the grid is asked for exactly as before; with them on it is asked with names=1 and a body without names is left out", async () => {
		const named = { ...MOD_GRID, names: MOD_GRID.rows.map((row) => row.map((_, i) => (i < 2 ? "grass_block" : null))) };
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		expect((await portOf(bridge, { heightGrid: true }).newestFrame()).unwrap("names off")?.heightGrid).toEqual(MOD_GRID);
		expect(bridge.height.queries).toEqual(["?frame=7&near=1"]);
		bridge.height.body = named;
		expect((await portOf(bridge, { heightGrid: true }).newestFrame()).unwrap("names sent unasked")?.heightGrid).toBeNull();
		const port = portOf(bridge, { heightGrid: true, gridNames: true });
		expect((await port.newestFrame()).unwrap("names on")?.heightGrid).toEqual(named);
		expect(bridge.height.queries.at(-1)).toBe("?frame=7&names=1&near=1");
		bridge.height.body = MOD_GRID;
		bridge.frameId++;
		expect((await port.newestFrame()).unwrap("names missing")?.heightGrid).toBeNull();
		bridge.stop();
	});

	describe.each([
		{ switch: "crosshair", path: "/crosshair", body: { name: "stone", blocks: 4, in_reach: true }, parsed: { kind: "target", name: "stone", blocks: 4, inReach: true } },
		{
			switch: "entities",
			path: "/entities",
			body: { entities: [{ kind: "zombie", box: { left: 0.25, top: 0.5, right: 0.5, bottom: 1 } }] },
			parsed: [{ kind: "zombie", box: { left: 160, top: 180, right: 320, bottom: 360 } }],
		},
		{
			switch: "visibleSurfaces",
			path: "/visible-surfaces",
			body: { surfaces: [{ name: "oak_log", box: { left: 0.5, top: 0.25, right: 0.75, bottom: 0.5 }, cells: 6, turn: { yaw: 20, pitch: -5 }, blocks: 7 }] },
			parsed: [{ name: "oak_log", box: { left: 320, top: 90, right: 480, bottom: 180 }, cells: 6, turn: { yaw: 20, pitch: -5 }, blocks: 7 }],
		},
		{
			switch: "screenCues",
			path: "/screen-cues",
			body: { crack: 4, attack: { where: "hotbar", eighths: 5 }, overlays: ["fire", "powder_snow"], furnace: { arrow: 3 }, action_bar: "Sleeping through the night" },
			parsed: {
				crack: 4,
				attack: { where: "hotbar", eighths: 5 },
				overlays: ["fire", "powderSnow"],
				furnace: { arrow: 3 },
				actionBar: "Sleeping through the night",
			},
		},
	] as const)("the --$switch switch", (read) => {
		const endpoint = (bridge: FakeBridge) => ({ crosshair: bridge.crosshair, entities: bridge.entities, visibleSurfaces: bridge.surfaces, screenCues: bridge.cues })[read.switch];

		test("off: its path is never asked, even when the mod serves it, and frames carry none", async () => {
			const bridge = new FakeBridge();
			endpoint(bridge).body = read.body;

			const port = portOf(bridge, {
				heightGrid: true,
				crosshair: read.switch !== "crosshair",
				entities: read.switch !== "entities",
				visibleSurfaces: read.switch !== "visibleSurfaces",
				screenCues: read.switch !== "screenCues",
			});

			await port.warmReads();
			expect((await port.newestFrame()).unwrap("frame")?.[read.switch]).toBeNull();
			expect(bridge.paths).not.toContain(read.path);
			bridge.stop();
		});

		test("on: each frame carries the mod's answer of that same frame, and asks for that frame", async () => {
			const bridge = new FakeBridge();
			endpoint(bridge).body = read.body;
			const port = portOf(bridge, { [read.switch]: true });
			expect((await port.newestFrame()).unwrap("frame")?.[read.switch]).toEqual(read.parsed);
			expect(endpoint(bridge).asked).toEqual(["7"]);
			bridge.stop();
		});

		test("on: another frame's answer, none for it (503), a malformed body, a coordinate or an extra key leave it null and the frame still comes", async () => {
			const bridge = new FakeBridge();
			const mod = endpoint(bridge);
			const port = portOf(bridge, { [read.switch]: true });
			mod.body = read.body;
			mod.frame = "6";
			expect((await port.newestFrame()).unwrap("another frame")).toMatchObject({ ref: { seq: 7 }, [read.switch]: null });
			mod.frame = null;
			mod.body = 503;
			expect((await port.newestFrame()).unwrap("503")).toMatchObject({ ref: { seq: 7 }, [read.switch]: null });
			mod.body = { ...read.body, pos: [10, 64, -3] };
			expect((await port.newestFrame()).unwrap("a coordinate under an extra key")?.[read.switch]).toBeNull();
			mod.body = {
				crosshair: { name: "x=10 y=64" },
				entities: { entities: [{ kind: "10 64 -3", box: { left: 0, top: 0, right: 1, bottom: 1 } }] },
				visibleSurfaces: { surfaces: [{ name: "Stone 10 64", box: { left: 0, top: 0, right: 1, bottom: 1 }, cells: 1, turn: { yaw: 0, pitch: 0 } }] },
				screenCues: { action_bar: "x".repeat(121) },
			}[read.switch];
			expect((await port.newestFrame()).unwrap("a coordinate for a name")?.[read.switch]).toBeNull();
			mod.body = { unrelated: true };
			expect((await port.newestFrame()).unwrap("malformed")?.[read.switch]).toBeNull();
			mod.body = read.body;
			expect((await port.newestFrame()).unwrap("recovered")?.[read.switch]).toEqual(read.parsed);
			bridge.stop();
		});

		test("on: a mod without it (404) is not asked again", async () => {
			const bridge = new FakeBridge();
			const port = portOf(bridge, { [read.switch]: true });
			expect((await port.newestFrame()).unwrap("404")?.[read.switch]).toBeNull();
			endpoint(bridge).body = read.body;
			expect((await port.newestFrame()).unwrap("after 404")?.[read.switch]).toBeNull();
			expect(bridge.paths.filter((p) => p === read.path)).toHaveLength(1);
			bridge.stop();
		});

		test("on: warming a cold lease gives the first picture its own answer", async () => {
			const bridge = new FakeBridge();
			endpoint(bridge).body = read.body;
			endpoint(bridge).cold = true;
			const port = portOf(bridge, { [read.switch]: true });
			await port.warmReads();
			expect(bridge.paths[0]).toBe(read.path);
			expect((await port.newestFrame()).unwrap("first picture")?.[read.switch]).toEqual(read.parsed);
			bridge.stop();
		});
	});

	test("entities are boxed in the pixels of the frame they came with, and a frame without its size carries none", async () => {
		const bridge = new FakeBridge();
		bridge.entities.body = { entities: [{ kind: "cow", box: { left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 } }] };
		bridge.frameSize = { width: 854, height: 480 };
		const port = portOf(bridge, { entities: true });
		expect((await port.newestFrame()).unwrap("source size")?.entities).toEqual([{ kind: "cow", box: { left: 85, top: 96, right: 257, bottom: 192 } }]);
		bridge.frameSize = null;
		expect((await port.newestFrame()).unwrap("no size")?.entities).toBeNull();
		bridge.stop();
	});

	test("a player's name is read as its profile name, and anything else is refused", async () => {
		const bridge = new FakeBridge();
		const player = { kind: "player", box: { left: 0, top: 0, right: 0.5, bottom: 0.5 } };
		bridge.entities.body = { entities: [{ ...player, name: "lamo_e5" }] };
		const port = portOf(bridge, { entities: true });
		expect((await port.newestFrame()).unwrap("named")?.entities).toEqual([{ kind: "player", box: { left: 0, top: 0, right: 320, bottom: 180 }, name: "lamo_e5" }]);
		bridge.entities.body = { entities: [{ ...player, name: "Lamo E5 at 10 64" }] };
		bridge.frameId++;
		expect((await port.newestFrame()).unwrap("a position for a name")?.entities).toBeNull();
		bridge.stop();
	});

	test("dropped item names are asked for only when the run switches them on, and a name that is not a display name is refused", async () => {
		const bridge = new FakeBridge();
		const item = { kind: "item", box: { left: 0, top: 0, right: 0.5, bottom: 0.5 } };
		bridge.entities.body = { entities: [{ ...item, item: "oak_log" }] };
		const without = portOf(bridge, { entities: true });
		await without.newestFrame();
		expect(bridge.entities.queries.at(-1)).toBe("?frame=7");
		const port = portOf(bridge, { entities: true, itemNames: true });
		expect((await port.newestFrame()).unwrap("named")?.entities).toEqual([{ kind: "item", box: { left: 0, top: 0, right: 320, bottom: 180 }, item: "oak_log" }]);
		expect(bridge.entities.queries.at(-1)).toBe("?frame=7&items=1");
		bridge.entities.body = { entities: [{ ...item, item: "Oak Log 10 64" }] };
		bridge.frameId++;
		expect((await port.newestFrame()).unwrap("a count for a name")?.entities).toBeNull();
		bridge.stop();
	});

	test("a surface past twelve blocks carries no distance, and one with a distance past twelve is refused", async () => {
		const bridge = new FakeBridge();
		const surface = { name: "stone", box: { left: 0, top: 0, right: 1, bottom: 1 }, cells: 576, turn: { yaw: 0, pitch: 0 } };
		bridge.surfaces.body = { surfaces: [surface] };
		const port = portOf(bridge, { visibleSurfaces: true });
		expect((await port.newestFrame()).unwrap("far")?.visibleSurfaces).toEqual([{ ...surface, box: { left: 0, top: 0, right: 640, bottom: 360 } }]);
		bridge.surfaces.body = { surfaces: [{ ...surface, blocks: 13 }] };
		bridge.frameId++;
		expect((await port.newestFrame()).unwrap("too precise")?.visibleSurfaces).toBeNull();
		bridge.stop();
	});

	test("a frame that draws no cue is an empty report, and a value past what the game draws is refused", async () => {
		const bridge = new FakeBridge();
		bridge.cues.body = {};
		const port = portOf(bridge, { screenCues: true });
		expect((await port.newestFrame()).unwrap("nothing drawn")?.screenCues).toEqual({ overlays: [] });

		for (const body of [{ crack: 10 }, { attack: { where: "hotbar", eighths: 9 } }, { furnace: { flame: 0 } }, { overlays: ["fire", "fire"] }, { overlays: [] }, { title: "" }]) {
			bridge.cues.body = body;
			bridge.frameId++;
			expect((await port.newestFrame()).unwrap(JSON.stringify(body))?.screenCues).toBeNull();
		}

		bridge.stop();
	});

	test("with all three switches on, a frame carries all three reads of its own frame", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		bridge.crosshair.body = { name: null };
		bridge.entities.body = { entities: [] };
		const frame = (await portOf(bridge, { heightGrid: true, crosshair: true, entities: true }).newestFrame()).unwrap("frame");
		expect(frame).toMatchObject({ heightGrid: MOD_GRID, crosshair: { kind: "nothing" }, entities: [] });
		bridge.stop();
	});
});
