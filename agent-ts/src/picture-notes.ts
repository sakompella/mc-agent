import { CROSSHAIR_LABEL, type Crosshair, renderCrosshair } from "../../sandbox/src/bridge/crosshair.ts";
import { ENTITIES_LABEL, type Entities, renderEntities } from "../../sandbox/src/bridge/entities.ts";
import { HEIGHT_GRID_LABEL, type HeightGrid, renderHeightGrid } from "../../sandbox/src/bridge/height-grid.ts";

/** What the mod read for a frame, beside its picture. A read is null when the run does not switch it on, or the mod had none for the frame. */
export type PictureReads = { heightGrid: HeightGrid | null; crosshair: Crosshair | null; entities: Entities | null };

/** What the text blocks that come right after a picture start with. Such a block leaves the conversation with its picture. */
export const PICTURE_NOTE_LABELS = [HEIGHT_GRID_LABEL, CROSSHAIR_LABEL, ENTITIES_LABEL] as const;

/** The text blocks that go right after the picture the reads were taken for, in this order. A read that is null gives none. */
export function pictureNotes({ heightGrid, crosshair, entities }: PictureReads): string[] {
	return [
		...(heightGrid === null ? [] : [`${HEIGHT_GRID_LABEL}${renderHeightGrid(heightGrid)}`]),
		...(crosshair === null ? [] : [`${CROSSHAIR_LABEL}${renderCrosshair(crosshair)}`]),
		...(entities === null ? [] : [`${ENTITIES_LABEL}${renderEntities(entities)}`]),
	];
}
