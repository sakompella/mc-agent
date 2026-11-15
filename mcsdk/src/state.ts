import type { ChatLine, EntityInView, FairState, HeightGrid, Hotbar, InReach, Observation, SeenEntity, Slot, SurfaceInView, VisibleSurface } from "./public.ts";

/** The source frame's size when its PNG header cannot be read: the default window's. */
const DEFAULT_FRAME = { width: 854, height: 480 };

/** How many chat lines, entities, surfaces and inventory stacks the text names at most. */
const SHOWN = { chat: 3, entities: 5, surfaces: 4, stacks: 12, hazards: 3 } as const;

/** The longest line of the text, and the longest text, in characters. */
export const STATE_LINE_CHARS = 160;

export const STATE_TEXT_CHARS = 600;

/** A drop this deep or deeper, in blocks below the feet, is named in `ground`. */
const DROP_BLOCKS = -3;

/** The width and height in the PNG's IHDR chunk, which the first 24 bytes hold. */
const frameSize = (png: string): { width: number; height: number } => {
	const header = Buffer.from(png.slice(0, 32), "base64");

	return header.length < 24 || header.toString("latin1", 12, 16) !== "IHDR" ? DEFAULT_FRAME : { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
};

const entityInView = (entity: SeenEntity, frame: { width: number; height: number }): EntityInView => {
	const centre = (entity.box.left + entity.box.right) / 2 / frame.width;
	const tall = (entity.box.bottom - entity.box.top) / frame.height;

	return { kind: entity.kind, side: centre < 1 / 3 ? "left" : centre > 2 / 3 ? "right" : "ahead", size: tall >= 0.4 ? "large" : tall >= 0.12 ? "medium" : "small" };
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

	return {
		name: surface.name,
		side: third(surface.box.left / frame.width, surface.box.right / frame.width, ["left", "ahead", "right"] as const),
		level: third(surface.box.top / frame.height, surface.box.bottom / frame.height, ["high", "middle", "low"] as const),
		size: share >= 0.1 ? "large" : share >= 0.02 ? "medium" : "small",
		blocks: surface.blocks,
	};
};

const inReach = (crosshair: Observation["crosshair"]): InReach | null => {
	if (crosshair === undefined || crosshair === null) return null;

	if (crosshair.kind === "nothing") return crosshair;

	if (crosshair.inReach === null) return null;

	return crosshair.inReach && crosshair.blocks !== null ? { kind: "target", name: crosshair.name, blocks: crosshair.blocks } : { kind: "nothing" };
};

/** The highest a cell's ground can be, in blocks from the feet, or null when the rays prove no upper bound. */
const highest = (cell: string): number | null => {
	const bound = /^(?:<=)?([+-]?\d+(?:\.5)?)\??$|\.\.([+-]?\d+(?:\.5)?)\?$/.exec(cell);
	const text = bound?.[1] ?? bound?.[2];

	return text === undefined ? null : Number(text);
};

const LATERAL = ["2 left", "1 left", "", "1 right", "2 right"] as const;

/** The height grid as one short text: the centre row's cells ahead, then the fluids and deep drops in the rows beside it, nearest first. */
const groundText = (grid: HeightGrid): string => {
	const skip = grid.from === 0 ? 1 : 0;
	const cellAt = (row: number, ahead: number): string => grid.rows[row]?.[ahead + skip] ?? grid.names?.[row]?.[ahead + skip] ?? "?";
	const width = (grid.rows[2]?.length ?? 0) - skip;
	const centre = Array.from({ length: width }, (_, ahead) => cellAt(2, ahead));
	const turn = /turned (\d+)° (left|right)/.exec(grid.turn);

	const hazards = [0, 1, 3, 4]
		.flatMap((row) =>
			Array.from({ length: width }, (_, ahead) => {
				const height = grid.rows[row]?.[ahead + skip] ?? null;
				const name = grid.names?.[row]?.[ahead + skip] ?? null;
				const top = height === null ? null : highest(height);

				if (height === null && name !== null) return [{ ahead, text: `${name} ${ahead + 1} ahead ${LATERAL[row]}` }];

				return top !== null && top <= DROP_BLOCKS ? [{ ahead, text: `drop ${height} ${ahead + 1} ahead ${LATERAL[row]}` }] : [];
			}).flat(),
		)
		.toSorted((a, b) => a.ahead - b.ahead)
		.slice(0, SHOWN.hazards)
		.map(({ text }) => text);

	return [`1-${width} ahead: ${centre.join(" ")}${turn === null ? "" : ` (grid ${turn[1]}° ${turn[2]})`}`, ...hazards].join("; ");
};

/** What `observation` and the newest `chat` lines show a player, and nothing else: the fields are copied or derived one by one, so no other field of the observation reaches it. */
export const fairState = (observation: Observation, chat: readonly ChatLine[] = []): FairState => {
	const frame = frameSize(observation.png);

	return {
		screen: observation.screen === null ? null : { kind: observation.screen.kind, title: observation.screen.title },
		hud: observation.hud,
		effects: observation.effects,
		hotbar: observation.hotbar,
		inventory: observation.inventory,
		camera: observation.camera,
		inBlock: observation.inBlock,
		crosshair: inReach(observation.crosshair),
		entities: observation.entities === undefined || observation.entities === null ? null : observation.entities.map((entity) => entityInView(entity, frame)),
		surfaces: observation.visibleSurfaces === undefined || observation.visibleSurfaces === null ? null : observation.visibleSurfaces.map((surface) => surfaceInView(surface, frame)),
		ground: observation.heightGrid === undefined || observation.heightGrid === null ? null : groundText(observation.heightGrid),
		sky: observation.sky,
		weather: observation.weather,
		chat: chat.slice(-SHOWN.chat).map(({ sender, text }) => ({ sender, text })),
	};
};

const ROMAN = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];

const clip = (line: string, chars: number): string => (line.length <= chars ? line : `${line.slice(0, chars - 1)}…`);

const hotbarText = (hotbar: Hotbar | null, inventory: readonly Slot[] | null): string | null => {
	if (hotbar !== null) {
		const stacks = hotbar.slots.flatMap((stack, slot) =>
			stack === null ? [] : [`${slot + 1} ${stack.name}${stack.count > 1 ? ` x${stack.count}` : ""}${stack.durability === undefined ? "" : ` ${Math.round(stack.durability * 100)}%`}`],
		);

		return `hotbar, slot ${hotbar.selected + 1} selected${hotbar.slots[hotbar.selected] === null ? " (empty)" : ""}: ${stacks.join(", ") || "empty"}`;
	}

	if (inventory === null) return null;
	const stacks = inventory.flatMap(({ group, index, item }) => (group === "hotbar" && item !== null ? [`${index + 1} ${item.name}${item.count > 1 ? ` x${item.count}` : ""}`] : []));

	return `hotbar: ${stacks.join(", ") || "empty"}`;
};

const inventoryText = (inventory: readonly Slot[]): string => {
	const counts = new Map<string, number>();

	for (const { group, item } of inventory) if (group === "inventory" && item !== null) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
	const stacks = [...counts].map(([name, count]) => `${name}${count > 1 ? ` x${count}` : ""}`);
	const shown = stacks.length > SHOWN.stacks ? [...stacks.slice(0, SHOWN.stacks), `${stacks.length - SHOWN.stacks} more`] : stacks;
	const worn = (group: Slot["group"]) => inventory.flatMap((slot) => (slot.group === group && slot.item !== null ? [slot.item.name] : []));
	const armor = worn("armor");
	const offhand = worn("offhand");

	return [
		`inventory (as E shows it): ${shown.join(", ") || "empty"}`,
		...(armor.length === 0 ? [] : [`armor ${armor.join(", ")}`]),
		...(offhand.length === 0 ? [] : [`offhand ${offhand.join(", ")}`]),
	].join("; ");
};

/**
 * `state` as a few lines of text for the main conversation, at most `STATE_TEXT_CHARS` characters, each line at most `STATE_LINE_CHARS`:
 * the screen, HUD, effects and sky; the camera, feet and crosshair; the hotbar; the inventory; the entities in view; the ground ahead; the surfaces in view; the chat.
 * A field the client does not report is left out.
 */
export const stateText = (state: FairState): string => {
	const { screen, hud, effects, camera, inBlock, crosshair, entities, surfaces, ground, sky, weather, chat } = state;

	const status = [
		screen === null ? null : `screen ${screen.kind}${screen.title === null ? "" : ` "${screen.title}"`}`,
		hud === null ? null : `health ${hud.health}/20, hunger ${hud.hunger}/20, armor ${hud.armor}${hud.air === null ? "" : `, air ${hud.air}/10`}, xp level ${hud.xpLevel}`,
		effects === null || effects.length === 0 ? null : `effects ${effects.map(({ name, level }) => `${name}${level > 1 ? ` ${ROMAN[level] ?? level}` : ""}`).join(", ")}`,
		sky === null ? null : `${sky}${weather === null || weather === "clear" ? "" : `, ${weather}`}`,
	];

	const view = [
		camera === null ? null : `camera yaw ${camera.yaw.toFixed(1)} pitch ${camera.pitch.toFixed(1)}`,
		inBlock === null ? null : `feet in block ${inBlock.x.toFixed(2)} ${inBlock.y.toFixed(2)} ${inBlock.z.toFixed(2)}`,
		crosshair === null ? null : crosshair.kind === "nothing" ? "crosshair: nothing in reach" : `crosshair: ${crosshair.name}, ${crosshair.blocks} block${crosshair.blocks === 1 ? "" : "s"}`,
	];

	const seen =
		entities === null
			? null
			: `in view: ${
					[
						...entities.slice(0, SHOWN.entities).map(({ kind, side, size }) => `${kind} ${side} ${size}`),
						...(entities.length > SHOWN.entities ? [`${entities.length - SHOWN.entities} more`] : []),
					].join(", ") || "no entities"
				}`;

	const shown =
		surfaces === null
			? null
			: `surfaces: ${
					[
						...surfaces.slice(0, SHOWN.surfaces).map(({ name, side, level, size, blocks }) => `${name} ${side} ${level} ${size}${blocks === null ? "" : ` ${blocks}b`}`),
						...(surfaces.length > SHOWN.surfaces ? [`${surfaces.length - SHOWN.surfaces} more`] : []),
					].join(", ") || "none named"
				}`;

	const lines = [
		status.filter((part) => part !== null).join("; "),
		view.filter((part) => part !== null).join("; "),
		hotbarText(state.hotbar, state.inventory),
		state.inventory === null ? null : inventoryText(state.inventory),
		seen,
		ground === null ? null : `ground ${ground}`,
		shown,
		chat.length === 0 ? null : `chat: ${chat.map(({ sender, text }) => `${sender === null ? "[server]" : `<${sender}>`} ${clip(text, 80)}`).join(" | ")}`,
	].flatMap((line) => (line === null || line === "" ? [] : [clip(line, STATE_LINE_CHARS)]));

	return clip(lines.join("\n"), STATE_TEXT_CHARS);
};
