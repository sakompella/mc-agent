import { nearAround } from "./around.ts";
import { cellHazard } from "./hazards.ts";
import { present } from "./present.ts";
import type { ChatLine, EntityInView, FairState, HeightGrid, Hotbar, InReach, Near, Observation, ScreenCues, SeenEntity, Slot, SurfaceInView, VisibleSurface } from "./public.ts";

/** How many chat lines, entities, surfaces, caption rows, inventory stacks and grid fluids the text names at most. */
const SHOWN = { chat: 3, entities: 4, surfaces: 4, subtitles: 5, stacks: 12, fluids: 3 } as const;

/** The longest line of the text but the hotbar's, which names all nine slots, in characters. */
export const STATE_LINE_CHARS = 160;

/** The longest text, in characters. Its lines come most useful first, so the end it cuts is of the surfaces and the inventory. */
export const STATE_TEXT_CHARS = 720;

const entityInView = (entity: SeenEntity, frame: { width: number; height: number }): EntityInView => {
	const centre = (entity.box.left + entity.box.right) / 2 / frame.width;
	const tall = (entity.box.bottom - entity.box.top) / frame.height;

	const side = centre < 1 / 3 ? "left" : centre > 2 / 3 ? "right" : "ahead";
	const size = tall >= 0.4 ? "large" : tall >= 0.12 ? "medium" : "small";

	return present({ kind: entity.kind, item: entity.item, blocks: entity.blocks, name: entity.name, side, size });
};

/** A third of the frame: where `from` to `to`, fractions of its width or height, are centred. */
const third = <T>(from: number, to: number, [low, middle, high]: readonly [T, T, T]): T => {
	const centre = (from + to) / 2;

	return centre < 1 / 3 ? low : centre > 2 / 3 ? high : middle;
};

/** The cells of the visible-surfaces grid, 32 by 18. */
const SURFACE_CELLS = 576;

/** A surface's size is its share of the grid's cells: large from a tenth of the screen, medium from a fiftieth. */
const surfaceInView = (surface: VisibleSurface, frame: { width: number; height: number }): SurfaceInView => {
	const share = surface.cells / SURFACE_CELLS;

	return present({
		name: surface.name,
		side: third(surface.box.left / frame.width, surface.box.right / frame.width, ["left", "ahead", "right"] as const),
		level: third(surface.box.top / frame.height, surface.box.bottom / frame.height, ["high", "middle", "low"] as const),
		size: share >= 0.1 ? "large" : share >= 0.02 ? "medium" : "small",
		blocks: surface.blocks,
	});
};

const inReach = (crosshair: Observation["crosshair"]): InReach | undefined => {
	if (crosshair === undefined) return undefined;

	if (crosshair.kind === "nothing") return crosshair;

	if (crosshair.inReach === undefined) return undefined;

	return crosshair.inReach && crosshair.blocks !== undefined ? { kind: "target", name: crosshair.name, blocks: crosshair.blocks } : { kind: "nothing" };
};

/** The ways the move keys walk, as the near ground names them and as the text says them. */
const WAYS = [
	["forward", "ahead"],
	["left", "left"],
	["right", "right"],
	["back", "behind"],
] as const;

/** How far below the feet a near cell's ground is: `-7` is 7, and `<=-8?`, a column with no ground within the read, is 8+. */
const depth = (ground: string): string => (ground.startsWith("<=") ? `${ground.slice(3, -1)}+` : ground.slice(1));

/**
 * What the guards of a walk stop for on the near ground, as the text says it: a fluid at the feet, then on each way the nearest lava, water (unless the feet are in
 * water already) or drop, nearest first.
 */
const nearHazards = (near: Near): string[] => {
	const wading = near.here.fluid === "water";

	const ways = WAYS.flatMap(([way, word]) => {
		const found = near[way].map((cell, rank) => ({ cell, ahead: rank + 1, hazard: cellHazard(cell, rank + 1, wading) })).find(({ hazard }) => hazard !== null);

		if (found === undefined) return [];

		return [{ ahead: found.ahead, text: `${found.hazard === "drop" ? `drop ${depth(found.cell.ground)} deep` : found.hazard} ${found.ahead} ${word}` }];
	});

	return [...(near.here.fluid === undefined ? [] : [`feet in ${near.here.fluid}`]), ...ways.toSorted((a, b) => a.ahead - b.ahead).map(({ text }) => text)];
};

/** The grid's rows beside its centre row, by their offset from it. */
const SIDE_ROWS = [
	[0, "2 left"],
	[1, "1 left"],
	[3, "1 right"],
	[4, "2 right"],
] as const;

/**
 * The ground as one short text: the hazards of the near ground (`nearHazards`); on a grid with the own column, its cell under the feet; the cells of the height
 * grid's centre row ahead, a cell the rays did not see `?`; then the fluids the grid's rays met on its side rows, nearest first.
 */
const groundText = (grid: HeightGrid): string => {
	const skip = grid.from === 0 ? 1 : 0;
	const cellAt = (rank: number): string => grid.rows[2]?.[rank] ?? grid.names?.[2]?.[rank] ?? "?";
	const ranks = grid.rows[2]?.length ?? 0;
	const centre = Array.from({ length: ranks - skip }, (_, ahead) => cellAt(ahead + skip));
	const turn = /turned (\d+)° (left|right)/.exec(grid.turn);
	const ahead = `1-${ranks - skip} ahead: ${centre.join(" ")}${turn === null ? "" : ` (grid ${turn[1]}° ${turn[2]})`}`;

	const fluids = SIDE_ROWS.flatMap(([row, side]) =>
		Array.from({ length: ranks }, (_, rank) => {
			const name = grid.rows[row]?.[rank] === null ? grid.names?.[row]?.[rank] : null;

			return name === null || name === undefined ? [] : [{ rank, text: `${name} ${rank < skip ? `${side} of the feet` : `${rank - skip + 1} ahead ${side}`}` }];
		}).flat(),
	)
		.toSorted((a, b) => a.rank - b.rank)
		.slice(0, SHOWN.fluids)
		.map(({ text }) => text);

	return [...(grid.near === undefined ? [] : nearHazards(grid.near)), ...(skip === 1 ? [`feet ${cellAt(0)}`] : []), ahead, ...fluids].join("; ");
};

/** What `observation` and the newest `chat` lines show a player, and nothing else: the fields are copied or derived one by one, so no other field of the observation reaches it. */
export const fairState = (observation: Observation, chat: readonly ChatLine[] = []): FairState =>
	present({
		screen: observation.screen === undefined ? undefined : present({ kind: observation.screen.kind, title: observation.screen.title }),
		hud: observation.hud,
		effects: observation.effects,
		hotbar: observation.hotbar,
		inventory: observation.inventory,
		camera: observation.camera,
		inBlock: observation.inBlock,
		coordinates: observation.coordinates,
		crosshair: inReach(observation.crosshair),
		entities: observation.entities?.map((entity) => entityInView(entity, observation)),
		surfaces: observation.visibleSurfaces?.map((surface) => surfaceInView(surface, observation)),
		around: observation.around === undefined ? undefined : nearAround(observation.around, observation.camera?.pitch),
		subtitles: observation.subtitles?.map(({ text, cue }) => present({ text, cue })),
		ground: observation.heightGrid === undefined ? undefined : groundText(observation.heightGrid),
		cues: observation.screenCues,
		sky: observation.sky,
		weather: observation.weather,
		chat: chat.slice(-SHOWN.chat).map(({ sender, text }) => present({ sender, text })),
	});

const COMPASS = ["south", "south-west", "west", "north-west", "north", "north-east", "east", "south-east"] as const;

/** The direction a yaw faces, in eight sectors of 45 degrees centred on south (0), west (90), north (180), east (-90) and between. A yaw on the edge of two sectors belongs to the one on its higher-yaw side: 22.5 is south-west, -22.5 south, 157.5 north, -157.5 north-east. */
export const compass = (yaw: number): (typeof COMPASS)[number] => COMPASS[((Math.floor((yaw + 22.5) / 45) % 8) + 8) % 8] ?? "south";

/** A distance as the state text says it: whole blocks up to 3, then the nearest even number, so a mob that moves a little does not change the text. */
const roughBlocks = (blocks: number): number => (blocks <= 3 ? blocks : 2 * Math.round(blocks / 2));

/** The entities in view the text names: the nearest first, those with no distance (over twelve blocks away) last in the order the mod gave them. */
const nearest = (entities: readonly EntityInView[]): readonly EntityInView[] =>
	entities.toSorted((a, b) => (a.blocks ?? Number.POSITIVE_INFINITY) - (b.blocks ?? Number.POSITIVE_INFINITY)).slice(0, SHOWN.entities);

const ROMAN = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];

const clip = (line: string, chars: number): string => (line.length <= chars ? line : `${line.slice(0, chars - 1)}…`);

/** The hotbar line, each stack after its slot number and a colon, so the number does not read as a count. */
const hotbarText = (hotbar: Hotbar | undefined, inventory: readonly Slot[] | undefined): string | null => {
	if (hotbar !== undefined) {
		const stacks = hotbar.slots.flatMap((stack, slot) =>
			stack === null ? [] : [`${slot + 1}: ${stack.name}${stack.count > 1 ? ` x${stack.count}` : ""}${stack.durability === undefined ? "" : ` ${Math.round(stack.durability * 100)}%`}`],
		);

		return `hotbar, slot ${hotbar.selected + 1} selected${hotbar.slots[hotbar.selected] === null ? " (empty)" : ""}: ${stacks.join(", ") || "empty"}`;
	}

	if (inventory === undefined) return null;
	const stacks = inventory.flatMap(({ group, index, item }) => (group === "hotbar" && item !== undefined ? [`${index + 1}: ${item.name}${item.count > 1 ? ` x${item.count}` : ""}`] : []));

	return `hotbar: ${stacks.join(", ") || "empty"}`;
};

const inventoryText = (inventory: readonly Slot[]): string | null => {
	const counts = new Map<string, number>();

	for (const { group, item } of inventory) if (group === "inventory" && item !== undefined) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
	const stacks = [...counts].map(([name, count]) => `${name}${count > 1 ? ` x${count}` : ""}`);
	const shown = stacks.length > SHOWN.stacks ? [...stacks.slice(0, SHOWN.stacks), `${stacks.length - SHOWN.stacks} more`] : stacks;
	const worn = (group: Slot["group"]) => inventory.flatMap((slot) => (slot.group === group && slot.item !== undefined ? [slot.item.name] : []));
	const armor = worn("armor");
	const offhand = worn("offhand");

	const parts = [
		...(shown.length === 0 ? [] : [`inventory (as E shows it): ${shown.join(", ")}`]),
		...(armor.length === 0 ? [] : [`armor ${armor.join(", ")}`]),
		...(offhand.length === 0 ? [] : [`offhand ${offhand.join(", ")}`]),
	];

	return parts.length === 0 ? null : parts.join("; ");
};

/** The least room an older chat message is shown in, in characters; one that would get less is left out. */
const CHAT_MIN_CHARS = 20;

/** The chat line, at most `STATE_LINE_CHARS`: the newest message gets the room it needs first and each older one the room left, so a cut falls on the oldest. */
const chatText = (chat: readonly ChatLine[]): string | null => {
	const shown: string[] = [];
	let room = STATE_LINE_CHARS - "chat: ".length;

	for (const { sender, text } of chat.toReversed()) {
		if (shown.length > 0 && room < CHAT_MIN_CHARS) break;
		const line = clip(`${sender === undefined ? "[server]" : `<${sender}>`} ${text}`, room);

		shown.unshift(line);
		room -= line.length + " | ".length;
	}

	return shown.length === 0 ? null : `chat: ${shown.join(" | ")}`;
};

/** The longest action bar, title or subtitle the text quotes, in characters. */
const CUE_TEXT_CHARS = 40;

const cuesText = ({ crack, attack, overlays, furnace, actionBar, title, subtitle }: ScreenCues): string | null => {
	const quoted = (label: string, text: string | undefined): string | null => (text === undefined ? null : `${label} "${clip(text, CUE_TEXT_CHARS)}"`);

	const parts = [
		crack === undefined ? null : `crack stage ${crack}/9`,
		attack === undefined ? null : `attack bar ${attack.eighths}/8 at the ${attack.where}`,
		overlays.length === 0 ? null : `overlays ${overlays.join(" ")}`,
		furnace === undefined
			? null
			: `furnace ${[furnace.flame === undefined ? null : `flame ${furnace.flame}/8`, furnace.arrow === undefined ? null : `arrow ${furnace.arrow}/8`].filter((part) => part !== null).join(" ")}`,
		quoted("action bar", actionBar),
		quoted("title", title),
		quoted("subtitle", subtitle),
	];

	const drawn = parts.filter((part) => part !== null);

	return drawn.length === 0 ? null : `cues: ${drawn.join("; ")}`;
};

/** A line of `label` and its items, or null for none: a line the text leaves out says the list is empty, or its read is off. */
const listed = (label: string, items: readonly string[]): string | null => (items.length === 0 ? null : `${label}: ${items.join(", ")}`);

/** How many of `items` past the first `shown` the text does not name, as its last item. */
const more = (items: readonly unknown[] | undefined, shown: number): string[] => (items === undefined || items.length <= shown ? [] : [`${items.length - shown} more`]);

/** The first line of the state text: the screen, HUD, effects and sky. */
const statusLine = ({ screen, hud, effects, sky, weather }: FairState): string =>
	[
		screen === undefined ? null : `screen ${screen.kind}${screen.title === undefined ? "" : ` "${screen.title}"`}`,
		hud === undefined
			? null
			: `health ${hud.health}/20${hud.hunger === undefined ? "" : `, hunger ${hud.hunger}/20`}, armor ${hud.armor}${hud.air === undefined ? "" : `, air ${hud.air}/10`}, xp level ${hud.xpLevel}`,
		effects === undefined || effects.length === 0 ? null : `effects ${effects.map(({ name, level }) => `${name}${level > 1 ? ` ${ROMAN[level] ?? level}` : ""}`).join(", ")}`,
		sky === undefined ? null : `${sky}${weather === undefined || weather === "clear" ? "" : `, ${weather}`}`,
	]
		.filter((part) => part !== null)
		.join("; ");

/** The second line of the state text: the camera, the feet and the crosshair. */
const viewLine = ({ camera, coordinates, inBlock, crosshair }: FairState): string =>
	[
		camera === undefined ? null : `camera yaw ${camera.yaw.toFixed(1)} (${compass(camera.yaw)}) pitch ${camera.pitch.toFixed(1)}`,
		coordinates === undefined ? null : `at ${coordinates.x.toFixed(1)} ${coordinates.y.toFixed(1)} ${coordinates.z.toFixed(1)} (x y z from the start)`,
		inBlock === undefined ? null : `feet in block ${inBlock.x.toFixed(2)} ${inBlock.y.toFixed(2)} ${inBlock.z.toFixed(2)}`,
		crosshair === undefined ? null : crosshair.kind === "nothing" ? "crosshair: nothing in reach" : `crosshair: ${crosshair.name}, ${crosshair.blocks} block${crosshair.blocks === 1 ? "" : "s"}`,
	]
		.filter((part) => part !== null)
		.join("; ");

/**
 * `state` as a few lines of text for the main conversation, at most `STATE_TEXT_CHARS` characters, each line but the hotbar's at most `STATE_LINE_CHARS`, the most useful first
 * so that the budget cuts the last: the screen, HUD, effects and sky; the camera, feet (and, in a run with `agent.coordinates`, where they are from the start)
 * and crosshair; the nearest entities in view with their distances; the ground; what is useful in sight all around (with `agent.sight: "around"`); the hotbar;
 * the chat; the action cues; the captions; the inventory; the surfaces in view.
 * A field the client does not report, and a list with nothing in it, is left out.
 */
export const stateText = (state: FairState): string => {
	const { entities, surfaces, around, subtitles, ground, cues, chat } = state;

	const seen = listed("nearby", [
		...nearest(entities ?? []).map(
			({ kind, item, blocks, name, side }) =>
				`${kind}${item === undefined ? "" : ` (${item})`}${name === undefined ? "" : ` (${name})`}${blocks === undefined ? "" : ` ${roughBlocks(blocks)}`} ${side}`,
		),
		...more(entities, SHOWN.entities),
	]);

	const shown = listed("surfaces", [
		...(surfaces ?? []).slice(0, SHOWN.surfaces).map(({ name, side, level, size, blocks }) => `${name} ${side} ${level} ${size}${blocks === undefined ? "" : ` ${blocks}b`}`),
		...more(surfaces, SHOWN.surfaces),
	]);

	const surrounding = listed(
		"around",
		(around ?? []).map(({ name, blocks, heading, vertical }) => `${name} ${blocks} ${heading}${vertical === undefined ? "" : ` ${vertical}`}`),
	);

	const captions = listed("subtitles", [
		...(subtitles ?? []).slice(0, SHOWN.subtitles).map(({ text, cue }) => `${cue === "left" ? "< " : ""}${text}${cue === "right" ? " >" : ""}`),
		...more(subtitles, SHOWN.subtitles),
	]);

	const hotbar = hotbarText(state.hotbar, state.inventory);

	const lines = [
		statusLine(state),
		viewLine(state),
		seen,
		ground === undefined ? null : `ground ${ground}`,
		surrounding,
		hotbar,
		chatText(chat),
		cues === undefined ? null : cuesText(cues),
		captions,
		state.inventory === undefined ? null : inventoryText(state.inventory),
		shown,
	].flatMap((line) => (line === null || line === "" ? [] : [line === hotbar ? line : clip(line, STATE_LINE_CHARS)]));

	return clip(lines.join("\n"), STATE_TEXT_CHARS);
};
