import type { Viewer } from "./render/viewer.ts";

declare global {
	interface Window {
		/** The running viewer, for the screenshot script (scripts/shot.ts). */
		lamoViewer?: Viewer;
	}
}
