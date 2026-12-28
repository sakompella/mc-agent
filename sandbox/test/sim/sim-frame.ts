import type { Around, HelperRead } from "../../../mcsdk/src/public.ts";
import { READ_NAMES } from "../../src/bridge/frame-reads.ts";
import type { Crosshair } from "../../src/bridge/crosshair.ts";
import type { Entities, FrameSize } from "../../src/bridge/entities.ts";
import type { HeightGrid } from "../../src/bridge/height-grid.ts";
import type { BootId } from "../../src/bridge/ids.ts";
import type { BridgeFrame, BridgeFrameRef } from "../../src/bridge/port.ts";
import type { Cues } from "../../src/bridge/screen-cues.ts";
import type { Surfaces } from "../../src/bridge/surfaces.ts";
import { encodeFrame } from "./render.ts";
import type { World } from "./world.ts";

/** How many recent frames' screen ids the client keeps. */
const FRAME_SCREEN_MEMORY = 64;

/** The size of the default game window, which the simulator reports for its frames unless told another. */
export const SIM_FRAME_SIZE: FrameSize = { width: 854, height: 480 };

/** What the simulated client draws and reads into each frame. */
export type SimFrameOptions = {
	world: World;
	/** Serve this picture in every frame instead of the stand-in. The smoke run uses a real screenshot. */
	framePng?: Uint8Array;
	/** Serve this height grid with every frame in the game world, as the mod does on a run that switches it on; `world` serves rows the screen shows nothing of, with the world's near ground. */
	heightGrid?: HeightGrid | "world";
	/** Serve this crosshair target with every frame in the game world, as the mod does on a run that switches it on; `world` serves the world's own. */
	crosshair?: Crosshair | "world";
	/** Serve these entities in view with every frame in the game world, as the mod does on a run that switches it on. */
	entities?: Entities;
	/** Serve these visible surfaces with every frame in the game world, as the mod does on a run that switches it on; `world` serves the world's grove as the camera sees it. */
	visibleSurfaces?: Surfaces | "world";
	/** Serve this around read with every frame in the game world, as the mod does on a run that switches it on; `world` serves the world's grove and mobs as seen from the feet in every direction. */
	around?: Around | "world";
	/** Serve these drawn action cues with every frame in the game world, as the mod does on a run that switches it on. */
	screenCues?: Cues;
	/** Serve a frame this many ticks after it is captured, as the mod serves one only once it has read it back. */
	readbackTicks?: number;
	/** The frame size the bridge reports beside each frame; `SIM_FRAME_SIZE` unless given. */
	frameSize?: FrameSize;
};

/** The frame the client captures of `world` now, at `capturedAt` on the bridge's clock: in the game world it carries the reads the run switches on. */
export const simFrame = (options: SimFrameOptions, ref: BridgeFrameRef, capturedAt: number): BridgeFrame => {
	const { world } = options;
	const screen = world.screenState();
	const inGame = screen.kind === "game";

	return {
		ref,
		screenId: world.screenId,
		png: options.framePng ?? encodeFrame(world.rendered(), ref.seq),
		size: options.frameSize ?? SIM_FRAME_SIZE,
		ageMsAtFetch: 0,
		capturedAtUtc: new Date(capturedAt).toISOString(),
		screen,
		camera: world.camera(),
		inBlock: world.inBlock(),
		coordinates: world.coordinates(),
		heightGrid: inGame ? (options.heightGrid === "world" ? world.heightGrid() : (options.heightGrid ?? null)) : null,
		crosshair: inGame ? (options.crosshair === "world" ? world.crosshair() : (options.crosshair ?? null)) : null,
		entities: inGame ? (options.entities ?? null) : null,
		visibleSurfaces: inGame ? (options.visibleSurfaces === "world" ? world.visibleSurfaces(options.frameSize ?? SIM_FRAME_SIZE) : (options.visibleSurfaces ?? null)) : null,
		around: inGame ? (options.around === "world" ? world.around() : (options.around ?? null)) : null,
		screenCues: inGame ? (options.screenCues ?? null) : null,
	};
};

/** `frame` with only those of its helper reads that `reads` names, as the port serves it. */
export const carrying = (frame: BridgeFrame, reads: readonly HelperRead[]): BridgeFrame => ({
	...frame,
	...Object.fromEntries(READ_NAMES.flatMap((name) => (reads.includes(name) ? [] : [[name, null]]))),
});

/** The frames the client captures, numbered: each is served once read back, `readbackTicks` ticks after its capture, and its screen id is kept for a click chosen on it. */
export class SimFrames {
	private seq = 0;
	/** Captured frames not yet read back, oldest first, with when each was captured on the process clock. */
	private readonly readingBack: { frame: BridgeFrame; at: number }[] = [];
	private readonly screens = new Map<number, number>();
	/** The frame served now, with when it was captured on the process clock. */
	newest: { frame: BridgeFrame; at: number } | null = null;

	constructor(private readonly options: SimFrameOptions) {}

	/** Captures the next frame of `boot` at `bridgeNow` on the bridge's clock and `clockNow` on the process clock, and answers its number. */
	capture(boot: BootId, bridgeNow: number, clockNow: number): number {
		this.seq += 1;
		this.screens.set(this.seq, this.options.world.screenId);
		this.screens.delete(this.seq - FRAME_SCREEN_MEMORY);
		this.readingBack.push({ frame: simFrame(this.options, { boot, seq: this.seq }, bridgeNow), at: clockNow });

		if (this.readingBack.length > (this.options.readbackTicks ?? 0)) this.newest = this.readingBack.shift()!;

		return this.seq;
	}

	/** The screen id the frame `seq` was drawn with, while it is recent. */
	screenOf(seq: number): number | null {
		return this.screens.get(seq) ?? null;
	}
}
