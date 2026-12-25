import { Match, Option, Schema } from "effect";
import { DIRECTIONS, Direction, type Quad } from "../wire.ts";

/**
 * Block states drawn as the game draws them, from the blockstate and model files in its client jar (`assets/minecraft/blockstates/`, `models/`): each state's faces baked into
 * quads, its boxes and the blockstate's turns applied. Tints are one colour per kind (grass, foliage, water), not by biome. Water and lava, which the game draws without a model,
 * are a box a little lower than a block. Blocks the game draws as entities (chests, signs, beds) have no faces here.
 */

const Vec = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]);

type Vec = typeof Vec.Type;

const Face = Schema.Struct({
	uv: Schema.optionalKey(Schema.Array(Schema.Number)),
	texture: Schema.String,
	cullface: Schema.optionalKey(Direction),
	rotation: Schema.optionalKey(Schema.Number),
	tintindex: Schema.optionalKey(Schema.Number),
});

const Element = Schema.Struct({
	from: Vec,
	to: Vec,
	rotation: Schema.optionalKey(Schema.Struct({ origin: Vec, axis: Schema.Literals(["x", "y", "z"]), angle: Schema.Number, rescale: Schema.optionalKey(Schema.Boolean) })),
	shade: Schema.optionalKey(Schema.Boolean),
	faces: Schema.Struct({
		down: Schema.optionalKey(Face),
		up: Schema.optionalKey(Face),
		north: Schema.optionalKey(Face),
		south: Schema.optionalKey(Face),
		west: Schema.optionalKey(Face),
		east: Schema.optionalKey(Face),
	}),
});

type Element = typeof Element.Type;

/** A file of `models/`: its parent, its textures by name (a `#name` refers to another) and its boxes. */
const ModelJson = Schema.Struct({
	parent: Schema.optionalKey(Schema.String),
	textures: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	elements: Schema.optionalKey(Schema.Array(Element)),
});

/** A model with its parents' textures and boxes folded in. */
interface ModelFile {
	readonly elements: ReadonlyArray<Element>;
	readonly textures: Readonly<Record<string, string>>;
}

const Placed = Schema.Struct({ model: Schema.String, x: Schema.optionalKey(Schema.Number), y: Schema.optionalKey(Schema.Number) });

type Placed = typeof Placed.Type;

/** A blockstate's model, or several to pick from, of which the game picks one at random: this view takes the first. */
const Apply = Schema.Union([Placed, Schema.Array(Placed)]);

/** A multipart piece's condition: properties with their allowed values (`a|b`, `!a`), or `OR` and `AND` of conditions. */
interface When {
	readonly [key: string]: string | boolean | ReadonlyArray<When>;
}

const When: Schema.Codec<When> = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean, Schema.Array(Schema.suspend((): Schema.Codec<When> => When))]));

/** A file of `blockstates/`: models by the properties a state has, or pieces each drawn when its condition holds. */
const Blockstate = Schema.Struct({
	variants: Schema.optionalKey(Schema.Record(Schema.String, Apply)),
	multipart: Schema.optionalKey(Schema.Array(Schema.Struct({ when: Schema.optionalKey(When), apply: Apply }))),
});

type Blockstate = typeof Blockstate.Type;

export interface Baked {
	readonly quads: ReadonlyArray<Quad>;
	readonly tint: number;
	readonly translucent: boolean;
	/** A full opaque cube: it hides its neighbours' faces against it. */
	readonly occludes: boolean;
	/** Water or lava: it hides its own kind's faces against it. */
	readonly fluid: string | null;
}

const NORMALS: Readonly<Record<Direction, Vec>> = { down: [0, -1, 0], up: [0, 1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0] };

type Pick3 = readonly [0 | 1, 0 | 1, 0 | 1];

/** For each direction, a face's corners from its top left, clockwise as seen from outside: whether each coordinate is the box's far one. */
const CORNERS: Readonly<Record<Direction, readonly [Pick3, Pick3, Pick3, Pick3]>> = {
	down: [
		[0, 0, 1],
		[1, 0, 1],
		[1, 0, 0],
		[0, 0, 0],
	],
	up: [
		[0, 1, 0],
		[1, 1, 0],
		[1, 1, 1],
		[0, 1, 1],
	],
	north: [
		[1, 1, 0],
		[0, 1, 0],
		[0, 0, 0],
		[1, 0, 0],
	],
	south: [
		[0, 1, 1],
		[1, 1, 1],
		[1, 0, 1],
		[0, 0, 1],
	],
	west: [
		[0, 1, 0],
		[0, 1, 1],
		[0, 0, 1],
		[0, 0, 0],
	],
	east: [
		[1, 1, 1],
		[1, 1, 0],
		[1, 0, 0],
		[1, 0, 1],
	],
};

const cornersOf = (dir: Direction, from: Vec, to: Vec): ReadonlyArray<Vec> => CORNERS[dir].map(([x, y, z]): Vec => [x === 1 ? to[0] : from[0], y === 1 ? to[1] : from[1], z === 1 ? to[2] : from[2]]);

/** The part of the texture a face shows when its model gives no `uv`, as the game takes it from the box. */
const defaultUv = (dir: Direction, [x0, y0, z0]: Vec, [x1, y1, z1]: Vec): ReadonlyArray<number> =>
	({
		down: [x0, 16 - z1, x1, 16 - z0],
		up: [x0, z0, x1, z1],
		north: [16 - x1, 16 - y1, 16 - x0, 16 - y0],
		south: [x0, 16 - y1, x1, 16 - y0],
		west: [z0, 16 - y1, z1, 16 - y0],
		east: [16 - z1, 16 - y1, 16 - z0, 16 - y0],
	})[dir];

const turn = (point: Vec, axis: "x" | "y" | "z", degrees: number, origin: Vec, scale = 1): Vec => {
	const radians = (degrees * Math.PI) / 180;
	const [cos, sin] = [Math.cos(radians), Math.sin(radians)];
	const [px, py, pz] = [point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]];

	const turned = Match.value(axis).pipe(
		Match.when("x", (): Vec => [px * scale, py * cos - pz * sin, py * sin + pz * cos]),
		Match.when("y", (): Vec => [px * cos + pz * sin, py * scale, -px * sin + pz * cos]),
		Match.when("z", (): Vec => [px * cos - py * sin, px * sin + py * cos, pz * scale]),
		Match.exhaustive,
	);

	return [turned[0] + origin[0], turned[1] + origin[1], turned[2] + origin[2]];
};

const CENTRE: Vec = [8, 8, 8];

const ORIGIN: Vec = [0, 0, 0];

/** A point of a model turned about `about` as a blockstate's `x` and `y` say: about x first, then y, each turn of 90° taking up to north and north to east. */
const placed = (point: Vec, x: number, y: number, about = CENTRE): Vec => turn(turn(point, "x", -x, about), "y", -y, about);

const roundedDirection = (vector: Vec): Direction =>
	DIRECTIONS.reduce<Direction>((best, dir) => {
		const dot = (of: Direction) => NORMALS[of][0] * vector[0] + NORMALS[of][1] * vector[1] + NORMALS[of][2] * vector[2];

		return dot(dir) > dot(best) ? dir : best;
	}, "up");

/** How much light a face gets by its facing, as the game shades faces: the top full, the sides less, the bottom half. */
const lightOf = (normal: Vec): number => {
	const length = Math.hypot(...normal) || 1;
	const [x, y, z] = [normal[0] / length, normal[1] / length, normal[2] / length];

	return x * x * 0.6 + z * z * 0.8 + y * y * (y > 0 ? 1 : 0.5);
};

const GRASS = 0x91bd59;

const FOLIAGE = 0x77ab2f;

const WATER = 0x3f76e4;

const TINTS: ReadonlyArray<readonly [RegExp, number]> = [
	[/^spruce_leaves$/, 0x619961],
	[/^birch_leaves$/, 0x80a755],
	[/^(oak|jungle|acacia|dark_oak|mangrove)_leaves$|^vine$/, FOLIAGE],
	[/^water$|^bubble_column$/, WATER],
	[/grass|fern|^sugar_cane$|^lily_pad$/, GRASS],
];

const TRANSLUCENT = /^water$|^ice$|stained_glass|^slime_block$|^honey_block$|^bubble_column$/;

/** Blocks drawn with holes in them, which never hide what is behind them. */
const CUTOUT = /leaves|glass|^ice$|spawner|^vault$|scaffolding|mangrove_roots|^barrier$|^slime_block$|^honey_block$/;

const NOT_DRAWN = new Set(["air", "cave_air", "void_air", "barrier", "light", "structure_void"]);

const FLUIDS = new Set(["water", "lava"]);

/** A state's block name and properties, from `name[key=value,...]`. */
export const parseState = (state: string): readonly [name: string, properties: ReadonlyMap<string, string>] => {
	const open = state.indexOf("[");

	if (open < 0) return [state, new Map()];

	return [
		state.slice(0, open),
		new Map(
			state
				.slice(open + 1, -1)
				.split(",")
				.map((pair): readonly [string, string] => {
					const [key = "", value = ""] = pair.split("=");

					return [key, value];
				}),
		),
	];
};

const unnamespaced = (name: string): string => name.replace(/^minecraft:/, "");

const matches = (when: When, properties: ReadonlyMap<string, string>): boolean =>
	Object.entries(when).every(([key, value]) => {
		if (Array.isArray(value)) return key === "OR" ? value.some((each) => matches(each, properties)) : value.every((each) => matches(each, properties));
		const wanted = String(value);
		const negated = wanted.startsWith("!");

		return (
			wanted
				.replace("!", "")
				.split("|")
				.includes(properties.get(key) ?? "") !== negated
		);
	});

const first = (apply: typeof Apply.Type): Placed | undefined => ("model" in apply ? apply : apply[0]);

const variantMatches = (key: string, properties: ReadonlyMap<string, string>): boolean =>
	key === "" ||
	key.split(",").every((pair) => {
		const [name = "", value = ""] = pair.split("=");

		return properties.get(name) === value;
	});

/** The variant a state matches. The telemetry names a placed block without its properties: such a state gets the upright variant of a log or pillar, else the first. */
const variantOf = (keys: ReadonlyArray<string>, properties: ReadonlyMap<string, string>): string | undefined =>
	keys.find((each) => variantMatches(each, properties)) ?? (properties.size === 0 ? (keys.find((each) => each === "axis=y") ?? keys[0]) : undefined);

/** The models a blockstate file gives a state: those of its variant, or every multipart piece whose condition holds. */
export const modelsFor = (blockstate: Blockstate, properties: ReadonlyMap<string, string>): ReadonlyArray<Placed> => {
	if (blockstate.variants !== undefined) {
		const key = variantOf(Object.keys(blockstate.variants), properties);
		const apply = key === undefined ? undefined : blockstate.variants[key];

		return apply === undefined ? [] : Option.toArray(Option.fromUndefinedOr(first(apply)));
	}

	return (blockstate.multipart ?? []).flatMap((piece) => (piece.when === undefined || matches(piece.when, properties) ? Option.toArray(Option.fromUndefinedOr(first(piece.apply))) : []));
};

/** The block models of a client jar, read through `read` (a jar entry's bytes by its path). */
export const blockModels = (read: (path: string) => Uint8Array | undefined) => {
	const decoded = <A>(schema: Schema.Codec<A, unknown>, path: string): A | undefined => {
		const bytes = read(path);

		return bytes === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(schema))(new TextDecoder().decode(bytes)));
	};

	const modelFiles = new Map<string, ModelFile>();

	const modelFile = (name: string): ModelFile => {
		const key = unnamespaced(name);
		const kept = modelFiles.get(key);

		if (kept !== undefined) return kept;
		const file = decoded(ModelJson, `assets/minecraft/models/${key}.json`);
		const parent = file?.parent === undefined ? { elements: [], textures: {} } : modelFile(file.parent);
		const model = { elements: file?.elements ?? parent.elements, textures: { ...parent.textures, ...file?.textures } };
		modelFiles.set(key, model);

		return model;
	};

	const textures: Array<string> = [];
	const textureIndex = new Map<string, number>();

	const textureOf = (model: ModelFile, reference: string): number | undefined => {
		let name = reference;

		for (let depth = 0; name.startsWith("#") && depth < 8; depth += 1) name = model.textures[name.slice(1)] ?? "";

		if (name === "" || name.startsWith("#")) return undefined;
		const path = unnamespaced(name);

		if (!textureIndex.has(path)) {
			textureIndex.set(path, textures.length);
			textures.push(path);
		}

		return textureIndex.get(path);
	};

	const quadsOf = (model: ModelFile, x: number, y: number): ReadonlyArray<Quad> =>
		model.elements.flatMap((element) =>
			DIRECTIONS.flatMap((dir) => {
				const face = element.faces[dir];
				const texture = face === undefined ? undefined : textureOf(model, face.texture);

				if (face === undefined || texture === undefined) return [];
				const box = element.rotation;
				const scale = box?.rescale === true ? 1 / Math.cos((Math.abs(box.angle) * Math.PI) / 180) : 1;
				const corners = cornersOf(dir, element.from, element.to).map((corner) => placed(box === undefined ? corner : turn(corner, box.axis, box.angle, box.origin, scale), x, y));
				const [u0 = 0, v0 = 0, u1 = 16, v1 = 16] = face.uv ?? defaultUv(dir, element.from, element.to);

				const uvs = [
					[u0, v0],
					[u1, v0],
					[u1, v1],
					[u0, v1],
				];

				const steps = (((face.rotation ?? 0) / 90) % 4) + 4;
				const [a = ORIGIN, b = ORIGIN, c = ORIGIN] = corners;

				const normal: Vec = [
					(b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
					(b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
					(b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]),
				];

				return [
					{
						corners: corners.flatMap((corner) => corner.map((value) => Math.round((value / 16) * 1e4) / 1e4)),
						uv: uvs.flatMap((_, index) => (uvs[(index + steps) % 4] ?? [0, 0]).map((value) => value / 16)),
						texture,
						cull: face.cullface === undefined ? null : roundedDirection(placed(NORMALS[face.cullface], x, y, ORIGIN)),
						light: element.shade === false ? 1 : Math.round(lightOf([-normal[0], -normal[1], -normal[2]]) * 100) / 100,
						tint: face.tintindex !== undefined,
					},
				];
			}),
		);

	const fluidQuads = (name: string): ReadonlyArray<Quad> =>
		quadsOf(
			{
				elements: [
					{
						from: [0, 0, 0],
						to: [16, 14, 16],
						faces: Object.fromEntries(DIRECTIONS.map((dir) => [dir, { texture: "#still", cullface: dir, tintindex: name === "water" ? 0 : undefined }])),
					},
				],
				textures: { still: `block/${name}_still` },
			},
			0,
			0,
		);

	const models = new Map<string, Baked | undefined>();

	const bakedOf = (state: string): Baked | undefined => {
		if (models.has(state)) return models.get(state);
		const [name, properties] = parseState(state);

		const quads = NOT_DRAWN.has(name)
			? []
			: FLUIDS.has(name)
				? fluidQuads(name)
				: modelsFor(decoded(Blockstate, `assets/minecraft/blockstates/${name}.json`) ?? {}, properties).flatMap((part) => quadsOf(modelFile(part.model), part.x ?? 0, part.y ?? 0));

		const full = quads.length === 6 && quads.every((quad) => quad.cull !== null && quad.corners.every((value) => value === 0 || value === 1));

		const model =
			quads.length === 0
				? undefined
				: {
						quads,
						tint: TINTS.find(([pattern]) => pattern.test(name))?.[1] ?? GRASS,
						translucent: TRANSLUCENT.test(name),
						occludes: full && !CUTOUT.test(name) && !TRANSLUCENT.test(name),
						fluid: FLUIDS.has(name) ? name : null,
					};

		models.set(state, model);

		return model;
	};

	return { bakedOf, textures: (): ReadonlyArray<string> => textures };
};

export type BlockModels = ReturnType<typeof blockModels>;
