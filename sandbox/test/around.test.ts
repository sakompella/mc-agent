import { expect, test } from "bun:test";
import { headingOf, nearAround, verticalOf } from "../../mcsdk/src/around.ts";
import type { Around, Heading, Observation } from "../../mcsdk/src/public.ts";
import { compass, fairState, stateText } from "../../mcsdk/src/state.ts";
import type { JsonValue } from "@earendil-works/chord";
import { parseAround } from "../src/bridge/around.ts";

test("the camera's facing word is eight-way from the yaw, 0 south, 90 west, -90 east, 180 north, with each boundary on the higher-yaw side", () => {
	const words = (yaws: number[]) => yaws.map(compass);

	expect(words([0, 45, 90, 135, -180, -135, -90, -45])).toEqual(["south", "south-west", "west", "north-west", "north", "north-east", "east", "south-east"]);
	expect(words([92, 179.9, -179.9, 22.4, -22.4, 67.4, 112.4, -112.4])).toEqual(["west", "north", "north", "south", "south", "south-west", "west", "east"]);
	expect(words([22.5, 67.5, 112.5, 157.5, -22.5, -67.5, -112.5, -157.5])).toEqual(["south-west", "west", "north-west", "north", "south", "south-east", "east", "north-east"]);
	expect(words([-22.6, 157.4, 360, -360, 540, -540])).toEqual(["south-east", "north-west", "south", "south", "north", "north"]);
});

test("the state line's camera carries the facing word, with no read on and in any sight", () => {
	const seen: Observation = { frame: "a:1", width: 640, height: 360, capturedAt: "2026-11-22T12:00:00.000Z", slots: [], camera: { yaw: 92, pitch: 10 } };

	expect(stateText(fairState(seen))).toContain("camera yaw 92.0 (west) pitch 10.0");
	expect(stateText(fairState({ ...seen, camera: { yaw: -22.5, pitch: -5 } }))).toContain("camera yaw -22.5 (south) pitch -5.0");
});

test("a turn's heading is one of eight sectors of 45 degrees, an edge belonging to the sector farther from ahead, and up or down past 30 degrees of pitch", () => {
	const headings = (yaws: number[]) => yaws.map((yaw) => headingOf({ yaw, pitch: 0 }));

	expect(headings([0, 45, 90, 135, 180, -45, -90, -135, -180])).toEqual(["ahead", "ahead-right", "right", "behind-right", "behind", "ahead-left", "left", "behind-left", "behind"]);
	expect(headings([22.4, 22.5, 67.4, 67.5, 112.5, 157.4, 157.5, -22.4, -22.5, -157.5])).toEqual([
		"ahead",
		"ahead-right",
		"ahead-right",
		"right",
		"behind-right",
		"behind-right",
		"behind",
		"ahead",
		"ahead-left",
		"behind",
	] satisfies Heading[]);
	expect([-31, -30, 0, 30, 31].map((pitch) => verticalOf({ yaw: 0, pitch }))).toEqual(["up", undefined, undefined, undefined, "down"]);
});

const around: Around = {
	blocks: [
		{ name: "grass_block", blocks: 1.2, turn: { yaw: 0, pitch: 80 }, heading: "ahead", vertical: "down" },
		{ name: "oak_log", blocks: 6.4, turn: { yaw: 90, pitch: 0 }, heading: "right" },
		{ name: "iron_ore", blocks: 14.2, turn: { yaw: -135, pitch: 40 }, heading: "behind-left", vertical: "down" },
		{ name: "oak_log", blocks: 9.9, turn: { yaw: 0, pitch: 0 }, heading: "ahead" },
		{ name: "water", blocks: 20, turn: { yaw: 30, pitch: 10 }, heading: "ahead-right" },
	],
	entities: [{ kind: "zombie", blocks: 5, turn: { yaw: 180, pitch: 0 }, heading: "behind" }],
};

test("the state line names the nearest of each useful block id and entity kind in sight, nearest first, and leaves out the common ones", () => {
	expect(nearAround(around)).toEqual([
		{ name: "zombie", blocks: 5, heading: "behind" },
		{ name: "oak_log", blocks: 6, heading: "right" },
		{ name: "iron_ore", blocks: 14, heading: "behind-left", vertical: "down" },
		{ name: "water", blocks: 20, heading: "ahead-right" },
	]);
	const seen: Observation = { frame: "a:1", width: 640, height: 360, capturedAt: "2026-11-22T12:00:00.000Z", slots: [], around };

	expect(stateText(fairState(seen))).toContain("around: zombie 5 behind, oak_log 6 right, iron_ore 14 behind-left down, water 20 ahead-right");
	expect(stateText(fairState({ ...seen, around: { blocks: [], entities: [] } }))).not.toContain("around:");
	expect(stateText(fairState({ ...seen, around: undefined }))).not.toContain("around:");
});

test("the state line says up or down from the horizon, whichever way the camera is pitched", () => {
	const ahead = (pitch: number) => ({ name: "oak_log", blocks: 4, turn: { yaw: 0, pitch }, heading: "ahead" as const });
	const seen: Observation = { frame: "a:1", width: 640, height: 360, capturedAt: "2026-11-22T12:00:00.000Z", slots: [] };
	const said = (camera: number, turn: number) => fairState({ ...seen, camera: { yaw: 0, pitch: camera }, around: { blocks: [ahead(turn)], entities: [] } }).around?.[0]?.vertical;

	expect([said(60, -60), said(60, 0), said(-50, 0), said(-50, 95)]).toEqual([undefined, "down", "up", "down"]);
});

test("the mod's answer is parsed with each place's heading, and refused when it has another shape", () => {
	const parsed = parseAround({
		blocks: [{ name: "iron_ore", blocks: 14.2, turn: { yaw: -135, pitch: 40 }, at: { x: 3, y: 60, z: -20 } }],
		entities: [{ kind: "player", name: "Alex", blocks: 6, turn: { yaw: 10, pitch: 0 } }],
	}).unwrap("parse");

	expect(parsed.blocks).toEqual([{ name: "iron_ore", blocks: 14.2, turn: { yaw: -135, pitch: 40 }, heading: "behind-left", vertical: "down", at: { x: 3, y: 60, z: -20 } }]);
	expect(parsed.entities).toEqual([{ kind: "player", name: "Alex", blocks: 6, turn: { yaw: 10, pitch: 0 }, heading: "ahead" }]);

	const wrong: JsonValue[] = [
		{ blocks: [] },
		{ blocks: [], entities: [], extra: 1 },
		{ blocks: [{ name: "Iron Ore", blocks: 1, turn: { yaw: 0, pitch: 0 } }], entities: [] },
		{ blocks: [{ name: "stone", blocks: 99, turn: { yaw: 0, pitch: 0 } }], entities: [] },
	];

	for (const bad of wrong) expect(parseAround(bad).isErr()).toBe(true);
});
