import type { Around, AroundBlock, AroundNear, Heading, Turn } from "./public.ts";

const HEADINGS = ["ahead", "ahead-right", "right", "behind-right", "behind", "behind-left", "left", "ahead-left"] as const satisfies readonly Heading[];

/** A turn of more than this many degrees of pitch is up or down. */
const VERTICAL_DEGREES = 30;

/** Which way a turn from the camera points: one of eight sectors of 45 degrees, centred on 0 ahead and 90 right (yaw positive right). A yaw on the edge of two sectors belongs to the one farther from ahead. */
export const headingOf = ({ yaw }: Turn): Heading => {
	const sector = Math.floor((Math.abs(yaw) + 22.5) / 45);
	const index = yaw < 0 && sector !== 0 && sector !== 4 ? 8 - sector : sector;

	return HEADINGS[index] ?? "behind";
};

/** `up` or `down` when a pitch (positive down) is past 30 degrees, else absent. */
export const verticalOf = ({ pitch }: Turn): "up" | "down" | undefined => (pitch > VERTICAL_DEGREES ? "down" : pitch < -VERTICAL_DEGREES ? "up" : undefined);

/** Block ids the state text names: ores and ancient debris, logs and stems, water and lava, and the blocks a player works at. */
const USEFUL = /(?:_ore|_log|_stem)$|^(?:ancient_debris|water|lava|crafting_table|furnace|blast_furnace|smoker|chest|trapped_chest|barrel|ender_chest|enchanting_table|anvil|bed)$/;

/** The most things the state text names from all around: nearest of each useful block id, and of each entity kind. */
const NAMED = 6;

/** The place as the state text names it: `up` and `down` are from the horizon, so the pitch of the camera is added to that of the turn. */
const near = (name: string, { blocks, heading, turn }: { blocks: number; heading: Heading; turn: Turn }, cameraPitch: number): AroundNear => {
	const vertical = verticalOf({ yaw: turn.yaw, pitch: cameraPitch + turn.pitch });
	const named: AroundNear = { name, blocks: Math.max(1, Math.round(blocks)), heading };

	if (vertical !== undefined) named.vertical = vertical;

	return named;
};

/** The nearest place of each useful block id and of each entity kind in sight of a camera at `cameraPitch`, nearest first, at most six. */
export const nearAround = ({ blocks, entities }: Around, cameraPitch = 0): readonly AroundNear[] => {
	const blockNearest = new Map<string, AroundBlock>();

	for (const block of blocks) if (USEFUL.test(block.name) && !blockNearest.has(block.name)) blockNearest.set(block.name, block);
	const entityNearest = new Map<string, Around["entities"][number]>();

	for (const entity of entities) if (!entityNearest.has(entity.kind)) entityNearest.set(entity.kind, entity);

	return [...[...blockNearest].map(([name, spot]) => near(name, spot, cameraPitch)), ...[...entityNearest].map(([kind, spot]) => near(kind, spot, cameraPitch))]
		.toSorted((a, b) => a.blocks - b.blocks)
		.slice(0, NAMED);
};
