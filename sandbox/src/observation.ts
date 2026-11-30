import type * as sdk from "../../mcsdk/src/public.ts";
import { present } from "../../mcsdk/src/present.ts";
import type { Entities } from "./bridge/entities.ts";
import type { BridgeFrame } from "./bridge/port.ts";
import { shownHotbar, shownHud } from "./bridge/screen.ts";

/** The size of an observation's frame when the bridge reports none beside it (an older mod): the default game window's. */
const DEFAULT_FRAME_SIZE = { width: 854, height: 480 } as const;

/** The helper reads an observation copies from its frame as the bridge sent them. */
type FrameRead = "coordinates" | "heightGrid" | "crosshair" | "visibleSurfaces" | "around" | "screenCues";

/** The entities read, with a dropped item's name only when the run has the `itemNames` read. */
const namedEntities = (entities: Entities | null, withItems: boolean): readonly sdk.SeenEntity[] | undefined => {
	if (entities === null) return undefined;

	return withItems ? entities : entities.map((entity) => present({ kind: entity.kind, box: entity.box, blocks: entity.blocks, name: entity.name }));
};

/** What the frame's screen state shows: the screen, the HUD, the hotbar, the slots, the carried stack and the screen's other readings. */
const screenParts = (screen: BridgeFrame["screen"], screenId: BridgeFrame["screenId"]) => {
	if (screen === null) return { hud: shownHud(null), hotbar: shownHotbar(null), slots: [] };

	return {
		screen: present({ id: screenId ?? undefined, kind: screen.kind, title: screen.title ?? undefined }),
		hud: shownHud(screen.hud),
		hotbar: shownHotbar(screen.hotbar),
		slots: screen.slots.flatMap(({ place, item, count }) => (place === null ? [] : [present({ group: place.group, index: place.index, item: item === null ? undefined : { name: item, count } })])),
		carried: screen.carried === null ? undefined : { name: screen.carried.item, count: screen.carried.count },
		effects: screen.effects ?? undefined,
		inventory: screen.inventory ?? undefined,
		sky: screen.sky ?? undefined,
		weather: screen.weather ?? undefined,
	};
};

/** The helper reads `reads` asks for, from the frame and, for `subtitles`, the caption rows of the last poll. */
const readParts = (frame: BridgeFrame, reads: readonly sdk.HelperRead[], subtitles: readonly sdk.SubtitleRow[] | null) => {
	const fromFrame = <K extends FrameRead>(read: K): NonNullable<BridgeFrame[K]> | undefined => (reads.includes(read) ? (frame[read] ?? undefined) : undefined);

	return {
		coordinates: fromFrame("coordinates"),
		heightGrid: fromFrame("heightGrid"),
		crosshair: fromFrame("crosshair"),
		entities: reads.includes("entities") ? namedEntities(frame.entities, reads.includes("itemNames")) : undefined,
		visibleSurfaces: fromFrame("visibleSurfaces"),
		around: fromFrame("around"),
		screenCues: fromFrame("screenCues"),
		subtitles: reads.includes("subtitles") ? (subtitles ?? undefined) : undefined,
	};
};

/** True when `frame` lacks a read that `reads` asks for and the bridge can warm (`itemNames`, `subtitles` and `coordinates` need no warming). */
export const lacksRead = (frame: BridgeFrame, reads: readonly sdk.HelperRead[]): boolean =>
	reads.some((read) => read !== "itemNames" && read !== "subtitles" && read !== "coordinates" && frame[read] === null);

/** The observation of `frame` with the helper reads `reads` asks for, its PNG as base64 when the run has `frames`. */
export const observationOf = (frame: BridgeFrame, reads: readonly sdk.HelperRead[], frames: boolean, subtitles: readonly sdk.SubtitleRow[] | null): sdk.Observation => {
	const { ref, png, size, capturedAtUtc, camera, inBlock } = frame;
	const shown = screenParts(frame.screen, frame.screenId);
	const read = readParts(frame, reads, subtitles);

	return present({
		frame: `${ref.boot}:${ref.seq}`,
		...(size ?? DEFAULT_FRAME_SIZE),
		png: frames && png !== null ? Buffer.from(png).toString("base64") : undefined,
		capturedAt: capturedAtUtc,
		screen: shown.screen,
		hud: shown.hud,
		hotbar: shown.hotbar,
		slots: shown.slots,
		carried: shown.carried,
		camera: camera ?? undefined,
		inBlock: inBlock ?? undefined,
		coordinates: read.coordinates,
		effects: shown.effects,
		inventory: shown.inventory,
		sky: shown.sky,
		weather: shown.weather,
		heightGrid: read.heightGrid,
		crosshair: read.crosshair,
		entities: read.entities,
		visibleSurfaces: read.visibleSurfaces,
		around: read.around,
		screenCues: read.screenCues,
		subtitles: read.subtitles,
	});
};
