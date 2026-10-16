/**
 * A stand-in for the mod's viewer feed, for working on the viewer without the game. It serves `GET /observe` with the mod's rules
 * (no Origin header, Bearer token) and streams the test scene of fake-scene.ts. It writes a feed config and token file to `--dir`;
 * point the viewer server at the config with `--config`.
 */
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { encodeFrame, type FeedMessage } from "../src/feed/wire.ts";
import type { BlockStates } from "../vendor/prismarine-viewer/models.js";
import { ENTITY_TYPES, entitiesAt, FLOOR_Y, HEIGHT, LAYOUT, MIN_Y, poseAt, sectionMessages, buildScene } from "./fake-scene.ts";
import { SERVED } from "./build-assets.ts";

const { values } = parseArgs({ options: { dir: { type: "string", default: "/tmp/lamo-fake-feed" }, port: { type: "string", default: "8777" } } });

const port = Number(values.port);

const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");

const tokenFile = join(values.dir, "viewer-feed-token");

const configFile = join(values.dir, "lamo-viewer-feed.json");

mkdirSync(values.dir, { recursive: true });

await Bun.write(tokenFile, token);

chmodSync(tokenFile, 0o600);

await Bun.write(configFile, JSON.stringify({ port, token_file: tokenFile }));

const blockStates: BlockStates = await Bun.file(join(SERVED, "blockStates.json")).json();

const scene = buildScene(blockStates);

const start = performance.now();

const seconds = (): number => (performance.now() - start) / 1000;

/** A block that comes and goes every 3 s, so the viewer re-meshes a changed section. */
const blinking = { x: LAYOUT.fallback.x + 8, y: FLOOR_Y + 1, z: LAYOUT.fallback.z };

const blinkingKey = `${blinking.x >> 4},${blinking.y >> 4},${blinking.z >> 4}`;

const blinkingIndex = ((blinking.y & 15) * 16 + (blinking.z & 15)) * 16 + (blinking.x & 15);

const glowstone = scene.palette.length;

scene.palette.push({ id: glowstone, state: "minecraft:glowstone", solid: true, rgb: 0xf7e9a3 });

let stopCurrent: (() => void) | null = null;

function observe(): Response {
	stopCurrent?.();
	const timers: Timer[] = [];

	const stop = (): void => {
		timers.forEach(clearInterval);
		stopCurrent = null;
	};

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const send = (m: FeedMessage): void => controller.enqueue(encodeFrame(m));
			const pose = poseAt(seconds());
			const sections = sectionMessages(scene, pose);

			send({ kind: "hello", dimension: "minecraft:overworld", minY: MIN_Y, height: HEIGHT });
			send({ kind: "palette", entries: scene.palette });
			sections.forEach(send);
			send({ kind: "snapshot-done", sections: sections.length });
			send({ kind: "entity-types", types: ENTITY_TYPES });
			timers.push(setInterval(() => send(poseAt(seconds())), 50));
			timers.push(setInterval(() => send({ kind: "entities", entities: entitiesAt(seconds()) }), 100));
			timers.push(
				setInterval(() => {
					const section = scene.sections.get(blinkingKey);

					if (section === undefined) return;
					section.ids[blinkingIndex] = section.ids[blinkingIndex] === glowstone ? 0 : glowstone;
					sectionMessages({ palette: scene.palette, sections: new Map([[blinkingKey, section]]) }, pose).forEach(send);
				}, 3000),
			);
			// A new viewer replaces this one, as in the mod.
			stopCurrent = () => {
				stop();
				controller.close();
			};
		},
		cancel: stop,
	});

	return new Response(stream, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
}

Bun.serve({
	hostname: "127.0.0.1",
	port,
	idleTimeout: 0,
	fetch(request) {
		if (request.headers.has("Origin")) return Response.json({ error: "Browser origins are not allowed" }, { status: 403 });

		if (request.headers.get("Authorization") !== `Bearer ${token}`) return Response.json({ error: "Unauthorized" }, { status: 401 });

		const path = new URL(request.url).pathname;

		if (path !== "/observe") return Response.json({ error: "Not found" }, { status: 404 });

		return request.method === "GET" ? observe() : Response.json({ error: "Expected GET" }, { status: 405 });
	},
});

console.log(`fake feed on 127.0.0.1:${port}, ${scene.sections.size} sections, ${scene.palette.length} palette entries; config ${configFile}`);
