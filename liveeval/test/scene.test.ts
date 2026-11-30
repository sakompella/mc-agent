import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Effect, Schema } from "effect";
import { ARENA_BOX, blocksOf, commands, digest, FAMILIES, FAMILY_REVISION, groundY, PARK_CELL, problems, Scene, trunk } from "../src/scene.ts";
import { drawScene } from "../src/scene-draw.ts";

/** `python_draws.py cliff_ledge 0` and `early_game 3`: what Python drew, at its revision 0. */
const PYTHON_SCENES = [
	{
		"blocks": [
			{ "height": 4, "kind": "platform", "rect": { "x0": 897, "x1": 914, "z0": 94, "z1": 115 } },
			{ "height": 2, "kind": "pit", "rect": { "x0": 902, "x1": 909, "z0": 104, "z1": 106 } },
			{ "height": 1, "kind": "pit", "rect": { "x0": 902, "x1": 909, "z0": 103, "z1": 103 } },
			{ "height": 1, "kind": "gold", "rect": { "x0": 906, "x1": 907, "z0": 97, "z1": 98 } },
		],
		"commands": [
			"fill 880 76 90 920 76 140 stone",
			"fill 880 77 90 920 84 140 air",
			"fill 897 77 94 914 80 115 stone",
			"fill 902 79 104 909 80 106 air",
			"fill 902 80 103 909 80 103 air",
			"fill 906 81 97 907 81 98 gold_block",
		],
		"digest": "ba26746e0c18",
		"family": "cliff_ledge",
		"kind": "scene",
		"objective": "walk to the gold block",
		"seed": 0,
		"start": { "pitch": 5, "x": 905.5, "y": 81, "yaw": 180, "z": 110.5 },
	},
	{
		"blocks": [
			{ "height": 5, "kind": "tree", "rect": { "x0": 908, "x1": 912, "z0": 117, "z1": 121 } },
			{ "height": 6, "kind": "tree", "rect": { "x0": 906, "x1": 910, "z0": 122, "z1": 126 } },
			{ "height": 2, "kind": "outcrop", "rect": { "x0": 911, "x1": 913, "z0": 110, "z1": 112 } },
		],
		"commands": [
			"fill 880 76 90 920 76 140 grass_block",
			"fill 880 77 90 920 84 140 air",
			"fill 911 77 110 913 78 112 stone",
			"fill 909 80 117 911 80 121 oak_leaves[persistent=true]",
			"fill 908 80 118 912 80 120 oak_leaves[persistent=true]",
			"fill 909 81 117 911 81 121 oak_leaves[persistent=true]",
			"fill 908 81 118 912 81 120 oak_leaves[persistent=true]",
			"fill 909 82 119 911 82 119 oak_leaves[persistent=true]",
			"fill 910 82 118 910 82 120 oak_leaves[persistent=true]",
			"fill 910 77 119 910 81 119 oak_log",
			"fill 907 81 122 909 81 126 oak_leaves[persistent=true]",
			"fill 906 81 123 910 81 125 oak_leaves[persistent=true]",
			"fill 907 82 122 909 82 126 oak_leaves[persistent=true]",
			"fill 906 82 123 910 82 125 oak_leaves[persistent=true]",
			"fill 907 83 124 909 83 124 oak_leaves[persistent=true]",
			"fill 908 83 123 908 83 125 oak_leaves[persistent=true]",
			"fill 908 77 124 908 82 124 oak_log",
		],
		"digest": "bb7e0ff966ff",
		"family": "early_game",
		"kind": "scene",
		"objective": "",
		"seed": 3,
		"start": { "pitch": 5, "x": 914.5, "y": 77, "yaw": 90, "z": 121.5 },
	},
];

const drawn = (family: (typeof FAMILIES)[number], seed: number) => Effect.runSync(drawScene(family, seed));

test("a Python scene's blocks build to the commands and digest Python wrote", () => {
	for (const python of PYTHON_SCENES) {
		const scene = Schema.decodeUnknownSync(Scene)({ ...python, revision: 0 });

		expect(commands(scene)).toEqual(python.commands);
		expect(digest(scene)).toBe(python.digest);
		expect(problems(scene)).toEqual([]);
	}
});

test("Python's revisions of a family are not drawn here", () => {
	for (const family of FAMILIES) {
		const error = Effect.runSync(Effect.flip(drawScene(family, 3, 0)));

		expect(error._tag).toBe("RevisionDrawnByPython");
		expect(FAMILY_REVISION[family]).toBe(1);
	}
});

const seeds = gs.tuples(gs.sampledFrom(FAMILIES), gs.integers({ minValue: 0, maxValue: Number.MAX_SAFE_INTEGER }));

test("every seed draws the same scene each time, fit to run, inside the box, with nothing on the parking cell", () => {
	hegel.test(
		(tc) => {
			const [family, seed] = tc.draw(seeds);
			const scene = drawn(family, seed);
			const [bx0, by0, bz0, bx1, by1, bz1] = ARENA_BOX;

			expect(drawn(family, seed)).toEqual(scene);
			expect(problems(scene)).toEqual([]);
			expect(scene.revision).toBe(FAMILY_REVISION[family]);
			expect(scene.start.y).toBe(groundY(scene));

			for (const command of commands(scene)) {
				const [x0 = 0, y0 = 0, z0 = 0, x1 = 0, y1 = 0, z1 = 0] = command.split(" ").slice(1, 7).map(Number);

				expect(x0 >= bx0 && x1 <= bx1 && z0 >= bz0 && z1 <= bz1 && y0 >= by0 && y1 <= by1).toBe(true);
			}

			for (const block of scene.blocks) {
				if (block.kind === "platform") continue;
				const [px, pz] = PARK_CELL;

				expect(px >= block.rect.x0 && px <= block.rect.x1 && pz >= block.rect.z0 && pz <= block.rect.z1).toBe(false);
			}
		},
		{ testCases: 40 },
	);
});

test("an early-game scene is 2 or 3 trees of 4 to 6 logs and one outcrop of 2 or 3, on grass", () => {
	hegel.test(
		(tc) => {
			const scene = drawn("early_game", tc.draw(gs.integers({ minValue: 0, maxValue: 1_000_000 })));
			const trees = blocksOf(scene, "tree");
			const outcrops = blocksOf(scene, "outcrop");

			expect([2, 3]).toContain(trees.length);
			expect(trees.every((tree) => tree.height >= 4 && tree.height <= 6)).toBe(true);
			expect(outcrops.map((outcrop) => outcrop.height >= 2 && outcrop.height <= 3)).toEqual([true]);
			expect(blocksOf(scene, "gold")).toEqual([]);
			expect(commands(scene)[0]).toEndWith(" grass_block");
			expect(commands(scene)).toContain(
				`fill ${trunk(trees[0]!)[0]} ${groundY(scene)} ${trunk(trees[0]!)[1]} ${trunk(trees[0]!)[0]} ${groundY(scene) + trees[0]!.height - 1} ${trunk(trees[0]!)[1]} oak_log`,
			);
		},
		{ testCases: 30 },
	);
});

test("the four yaws all turn up", () => {
	const yaws = new Set(Array.from({ length: 40 }, (_, seed) => drawn("cliff_ledge", seed).start.yaw));

	expect([...yaws].toSorted((a, b) => a - b)).toEqual([0, 90, 180, 270]);
});

test("the family rules catch a scene drawn for the other family, a missing outcrop and a gold off the platform", () => {
	const cliff = drawn("cliff_ledge", 4);
	const early = drawn("early_game", 4);

	expect(problems({ ...cliff, family: "early_game" })).toEqual(["this family has no gold"]);
	expect(problems({ ...early, family: "cliff_ledge" })).toEqual(["needs exactly one 2x2 gold block"]);
	expect(problems({ ...early, blocks: blocksOf(early, "tree") })).toEqual(["needs 2 or 3 separate trees a few blocks away, one of them in view, one stone outcrop, and all of them reachable on foot"]);
	expect(problems({ ...cliff, blocks: cliff.blocks.filter((block) => block.kind !== "platform") })).toContain(
		"needs a pit on the straight line that can be climbed out of, ground all round it and a visible gold",
	);

	const [x0] = ARENA_BOX;
	const moved = cliff.blocks.map((block) => (block.kind === "gold" ? { ...block, rect: { ...block.rect, x0: x0 + 2, x1: x0 + 3 } } : block));

	expect(problems({ ...cliff, blocks: moved })).toContain("gold off the platform");
});
