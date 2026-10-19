/**
 * Screenshots of the viewer page in headless Chromium, for checking rendering by eye. Opens the page, waits until the snapshot is in
 * and every loaded section is meshed, then saves one PNG per view. `--fake` adds close-ups of the fake feed's test scene.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Page } from "playwright-core";
import type { Status } from "../src/render/viewer.ts";
import { FLOOR_Y, LAYOUT } from "./fake-scene.ts";

const HEADLESS_SHELL = join(homedir(), "Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell");

type Vec = [number, number, number];

interface CameraPlacement {
	eye: Vec;
	target: Vec;
}

interface View {
	name: string;
	/** Where the camera goes, given the page's status; none keeps the page's own camera, which follows lamo. */
	camera?: (s: Status) => CameraPlacement;
}

const fixedCamera = (eye: Vec, target: Vec): View["camera"] => () => ({ eye, target });

const { values } = parseArgs({
	options: {
		url: { type: "string", default: "http://127.0.0.1:8770/" },
		out: { type: "string", default: "/tmp/t16-shots" },
		chrome: { type: "string", default: HEADLESS_SHELL },
		fake: { type: "boolean", default: false },
	},
});

const y = FLOOR_Y + 1;

const gridRows = 33;

const fakeViews: View[] = [
	{ name: "overview", camera: fixedCamera([-20, y + 45, -45], [36, y, 20]) },
	{ name: "grid-near", camera: fixedCamera([6, y + 7, -6], [14, y, 6]) },
	{ name: "grid-middle", camera: fixedCamera([30, y + 7, 20], [38, y, 32]) },
	{ name: "grid-far", camera: fixedCamera([50, y + 7, 40], [58, y, 54]) },
	{ name: "grid-end", camera: fixedCamera([20, y + 9, gridRows * 2 - 14], [30, y, gridRows * 2 - 2]) },
	{ name: "stairs-slabs", camera: fixedCamera([LAYOUT.nonDefault.x + 8, y + 5, LAYOUT.nonDefault.z - 7], [LAYOUT.nonDefault.x + 8, y, LAYOUT.nonDefault.z + 2]) },
	{ name: "stairs-from-west", camera: fixedCamera([LAYOUT.nonDefault.x - 5, y + 3.5, LAYOUT.nonDefault.z + 2], [LAYOUT.nonDefault.x + 2, y, LAYOUT.nonDefault.z + 2]) },
	{ name: "fluids", camera: fixedCamera([LAYOUT.fluids.x + 8, y + 6, LAYOUT.fluids.z - 5], [LAYOUT.fluids.x + 8, y, LAYOUT.fluids.z + 2]) },
	{ name: "tint", camera: fixedCamera([32, y + 8, LAYOUT.tint.z - 16], [32, y, LAYOUT.tint.z + 1]) },
	{ name: "fallback-boxes", camera: fixedCamera([LAYOUT.fallback.x + 4, y + 5, LAYOUT.fallback.z - 6], [LAYOUT.fallback.x + 4, y, LAYOUT.fallback.z + 1]) },
	{ name: "entities", camera: fixedCamera([12, y + 6, -14], [22, y, -3]) },
];

/** A close-up of lamo's marker and facing arrow, from wherever lamo is when the shot is taken. */
function nearLamo({ pose }: Status): CameraPlacement {
	const { x, y: feet, z } = pose ?? { x: 0, y: 0, z: 0 };

	return { eye: [x - 4, feet + 4, z - 5], target: [x, feet + 1.2, z] };
}

const views: View[] = [{ name: "follow" }, { name: "lamo", camera: nearLamo }, ...(values.fake ? fakeViews : [])];

const status = (page: Page): Promise<Status | null> => page.evaluate(() => window.lamoViewer?.status ?? null);

/** Waits until the snapshot is in and the mesh queue has stayed empty for a second. */
async function settled(page: Page): Promise<Status> {
	let quietSince = 0;

	for (let polls = 0; ; polls++) {
		const s = await status(page);

		if (polls % 20 === 19) console.log(`waiting: ${JSON.stringify(s)}`);
		const quiet = s !== null && s.snapshotDone && s.meshPending === 0 && s.sectionsLoaded > 0;
		quietSince = quiet ? quietSince || Date.now() : 0;

		if (s !== null && quiet && Date.now() - quietSince > 1000) return s;

		await Bun.sleep(250);
	}
}

mkdirSync(values.out, { recursive: true });

const browser = await chromium.launch({ executablePath: values.chrome, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });

const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

page.on("console", (m) => (m.type() === "error" || m.type() === "warning" ? console.log(`page ${m.type()}: ${m.text()}`) : undefined));

page.on("pageerror", (e) => console.log(`page error: ${e.message}`));

await page.goto(values.url);

const started = Date.now();

const ready = await settled(page);

console.log(`settled in ${((Date.now() - started) / 1000).toFixed(1)} s: ${JSON.stringify(ready)}`);

for (const view of views) {
	if (view.camera !== undefined) {
		const { eye, target } = view.camera((await status(page)) ?? ready);
		await page.evaluate(([e, t]) => window.lamoViewer?.lookAt({ x: e[0], y: e[1], z: e[2] }, { x: t[0], y: t[1], z: t[2] }), [eye, target] as const);
	}

	await Bun.sleep(400);
	const path = join(values.out, `${view.name}.png`);
	await page.screenshot({ path });
	console.log(path);
}

await browser.close();
