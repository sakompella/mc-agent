import { nearAround } from "./around.ts";
import { present } from "./present.ts";
import type { ChatLine, EntityInView, FairState, HeightGrid, Hotbar, InReach, Observation, ScreenCues, SeenEntity, Slot, SurfaceInView, VisibleSurface } from "./public.ts";

/** How many chat lines, entities, surfaces, caption rows and inventory stacks the text names at most. */
const SHOWN = { chat: 3, entities: 4, surfaces: 4, subtitles: 5, stacks: 12, hazards: 3 } as const;

/** The longest line of the text, and the longest text, in characters. */
export const STATE_LINE_CHARS = 160;

export const STATE_TEXT_CHARS = 600;

/** A drop this deep or deeper, in blocks below the feet, is named in `ground`. */
const DROP_BLOCKS = -3;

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

/** The highest a cell's ground can be, in blocks from the feet, or null when the rays prove no upper bound. */
export const highest = (cell: string): number | null => {
	const bound = /^(?:<=)?([+-]?\d+(?:\.5)?)\??$|\.\.([+-]?\d+(?:\.5)?)\?$/.exec(cell);
	const text = bound?.[1] ?? bound?.[2];

	return text === undefined ? null : Number(text);
};

const LATERAL = ["2 left", "1 left", "", "1 right", "2 right"] as const;

/**
 * The height grid as one short text: on a grid with the own column, its cell under the feet; the centre row's cells ahead; then the fluids and deep drops in the
 * rows beside them, nearest first. A cell the rays did not see stays `?`.
 */
const groundText = (grid: HeightGrid): string => {
	const skip = grid.from === 0 ? 1 : 0;
	const cellAt = (row: number, rank: number): string => grid.rows[row]?.[rank] ?? grid.names?.[row]?.[rank] ?? "?";
	const ranks = grid.rows[2]?.length ?? 0;
	const width = ranks - skip;
	const centre = Array.from({ length: width }, (_, ahead) => cellAt(2, ahead + skip));
	const turn = /turned (\d+)° (left|right)/.exec(grid.turn);
	const where = (row: number, rank: number): string => (rank < skip ? `${LATERAL[row]} of the feet` : `${rank - skip + 1} ahead ${LATERAL[row]}`);

	const hazards = [0, 1, 3, 4]
		.flatMap((row) =>
			Array.from({ length: ranks }, (_, rank) => {
				const height = grid.rows[row]?.[rank] ?? null;
				const name = grid.names?.[row]?.[rank] ?? null;
				const top = height === null ? null : highest(height);

				if (height === null && name !== null) return [{ rank, text: `${name} ${where(row, rank)}` }];

				return top !== null && top <= DROP_BLOCKS ? [{ rank, text: `drop ${height} ${where(row, rank)}` }] : [];
			}).flat(),
		)
		.toSorted((a, b) => a.rank - b.rank)
		.slice(0, SHOWN.hazards)
		.map(({ text }) => text);

	const ahead = `1-${width} ahead: ${centre.join(" ")}${turn === null ? "" : ` (grid ${turn[1]}° ${turn[2]})`}`;

	return [...(skip === 1 ? [`feet ${cellAt(2, 0)}`] : []), ahead, ...hazards].join("; ");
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
		around: observation.around === undefined ? undefined : nearAround(observation.around),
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

const hotbarText = (hotbar: Hotbar | undefined, inventory: readonly Slot[] | undefined): string | null => {
	if (hotbar !== undefined) {
		const stacks = hotbar.slots.flatMap((stack, slot) =>
			stack === null ? [] : [`${slot + 1} ${stack.name}${stack.count > 1 ? ` x${stack.count}` : ""}${stack.durability === undefined ? "" : ` ${Math.round(stack.durability * 100)}%`}`],
		);

		return `hotbar, slot ${hotbar.selected + 1} selected${hotbar.slots[hotbar.selected] === null ? " (empty)" : ""}: ${stacks.join(", ") || "empty"}`;
	}

	if (inventory === undefined) return null;
	const stacks = inventory.flatMap(({ group, index, item }) => (group === "hotbar" && item !== undefined ? [`${index + 1} ${item.name}${item.count > 1 ? ` x${item.count}` : ""}`] : []));

	return `hotbar: ${stacks.join(", ") || "empty"}`;
};

const inventoryText = (inventory: readonly Slot[]): string => {
	const counts = new Map<string, number>();

	for (const { group, item } of inventory) if (group === "inventory" && item !== undefined) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
	const stacks = [...counts].map(([name, count]) => `${name}${count > 1 ? ` x${count}` : ""}`);
	const shown = stacks.length > SHOWN.stacks ? [...stacks.slice(0, SHOWN.stacks), `${stacks.length - SHOWN.stacks} more`] : stacks;
	const worn = (group: Slot["group"]) => inventory.flatMap((slot) => (slot.group === group && slot.item !== undefined ? [slot.item.name] : []));
	const armor = worn("armor");
	const offhand = worn("offhand");

	return [
		`inventory (as E shows it): ${shown.join(", ") || "empty"}`,
		...(armor.length === 0 ? [] : [`armor ${armor.join(", ")}`]),
		...(offhand.length === 0 ? [] : [`offhand ${offhand.join(", ")}`]),
	].join("; ");
};

/** The longest action bar, title or subtitle the text quotes, in characters. */
const CUE_TEXT_CHARS = 40;

const cuesText = ({ crack, attack, overlays, furnace, actionBar, title, subtitle }: ScreenCues): string => {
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

	return `cues: ${parts.filter((part) => part !== null).join("; ") || "none drawn"}`;
};

/**
 * `state` as a few lines of text for the main conversation, at most `STATE_TEXT_CHARS` characters, each line at most `STATE_LINE_CHARS`:
 * the screen, HUD, effects and sky; the camera, feet (and, in a run with `agent.coordinates`, where they are from the start) and crosshair; the hotbar; the inventory; the nearest entities in view with their distances; the ground ahead; the surfaces in view; what is useful in sight all around (with `agent.sight: "around"`); the
 * action cues; the captions; the chat.
 * A field the client does not report is left out.
 */
export const stateText = (state: FairState): string => {
	const { screen, hud, effects, camera, inBlock, coordinates, crosshair, entities, surfaces, around, subtitles, ground, cues, sky, weather, chat } = state;

	const status = [
		screen === undefined ? null : `screen ${screen.kind}${screen.title === undefined ? "" : ` "${screen.title}"`}`,
		hud === undefined ? null : `health ${hud.health}/20, hunger ${hud.hunger}/20, armor ${hud.armor}${hud.air === undefined ? "" : `, air ${hud.air}/10`}, xp level ${hud.xpLevel}`,
		effects === undefined || effects.length === 0 ? null : `effects ${effects.map(({ name, level }) => `${name}${level > 1 ? ` ${ROMAN[level] ?? level}` : ""}`).join(", ")}`,
		sky === undefined ? null : `${sky}${weather === undefined || weather === "clear" ? "" : `, ${weather}`}`,
	];

	const view = [
		camera === undefined ? null : `camera yaw ${camera.yaw.toFixed(1)} (${compass(camera.yaw)}) pitch ${camera.pitch.toFixed(1)}`,
		coordinates === undefined ? null : `at ${coordinates.x.toFixed(1)} ${coordinates.y.toFixed(1)} ${coordinates.z.toFixed(1)} (x y z from the start)`,
		inBlock === undefined ? null : `feet in block ${inBlock.x.toFixed(2)} ${inBlock.y.toFixed(2)} ${inBlock.z.toFixed(2)}`,
		crosshair === undefined ? null : crosshair.kind === "nothing" ? "crosshair: nothing in reach" : `crosshair: ${crosshair.name}, ${crosshair.blocks} block${crosshair.blocks === 1 ? "" : "s"}`,
	];

	const seen =
		entities === undefined
			? null
			: `nearby: ${
					[
						...nearest(entities).map(
							({ kind, item, blocks, name, side }) =>
								`${kind}${item === undefined ? "" : ` (${item})`}${name === undefined ? "" : ` (${name})`}${blocks === undefined ? "" : ` ${roughBlocks(blocks)}`} ${side}`,
						),
						...(entities.length > SHOWN.entities ? [`${entities.length - SHOWN.entities} more`] : []),
					].join(", ") || "no entities in view"
				}`;

	const shown =
		surfaces === undefined
			? null
			: `surfaces: ${
					[
						...surfaces.slice(0, SHOWN.surfaces).map(({ name, side, level, size, blocks }) => `${name} ${side} ${level} ${size}${blocks === undefined ? "" : ` ${blocks}b`}`),
						...(surfaces.length > SHOWN.surfaces ? [`${surfaces.length - SHOWN.surfaces} more`] : []),
					].join(", ") || "none named"
				}`;

	const surrounding =
		around === undefined
			? null
			: `around: ${around.map(({ name, blocks, heading, vertical }) => `${name} ${blocks} ${heading}${vertical === undefined ? "" : ` ${vertical}`}`).join(", ") || "nothing useful in sight"}`;

	const captions =
		subtitles === undefined
			? null
			: `subtitles: ${
					[
						...subtitles.slice(0, SHOWN.subtitles).map(({ text, cue }) => `${cue === "left" ? "< " : ""}${text}${cue === "right" ? " >" : ""}`),
						...(subtitles.length > SHOWN.subtitles ? [`${subtitles.length - SHOWN.subtitles} more`] : []),
					].join(", ") || "none"
				}`;

	const lines = [
		status.filter((part) => part !== null).join("; "),
		view.filter((part) => part !== null).join("; "),
		hotbarText(state.hotbar, state.inventory),
		state.inventory === undefined ? null : inventoryText(state.inventory),
		seen,
		ground === undefined ? null : `ground ${ground}`,
		shown,
		surrounding,
		cues === undefined ? null : cuesText(cues),
		captions,
		chat.length === 0 ? null : `chat: ${chat.map(({ sender, text }) => `${sender === undefined ? "[server]" : `<${sender}>`} ${clip(text, 80)}`).join(" | ")}`,
	].flatMap((line) => (line === null || line === "" ? [] : [clip(line, STATE_LINE_CHARS)]));

	return clip(lines.join("\n"), STATE_TEXT_CHARS);
};
