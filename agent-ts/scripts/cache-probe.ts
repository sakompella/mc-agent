// Measures prompt-cache use of an agent build on a synthetic game, with a real model and no Minecraft.
// Usage: bun scripts/cache-probe.ts [--root DIR] [--steps N] [--steer "message"] [--seconds N] [--model sonnet|sonnet-low]
// --steer sends that message to the async build after 12 s and prints the events around it.
// DIR is an agent-ts checkout (default: this one), so the blocking build and the async build run the same probe.
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MemoryStorage } from "@earendil-works/pi-durable";

const { values } = parseArgs({ options: { root: { type: "string", default: join(import.meta.dir, "..") }, steps: { type: "string", default: "24" }, steer: { type: "string" }, seconds: { type: "string", default: "600" }, model: { type: "string", default: "sonnet" } } });
const root = resolve(values.root!);
const { createEndpointModels, apiKeyFromModelsFile, MODEL_SPECS } = await import(join(root, "src/model.ts"));
const { runEpisode } = await import(join(root, "src/run.ts"));
const { systemClock } = await import(join(root, "src/bridge.ts"));
const { logLines } = await import(join(root, "src/log.ts"));

const W = 640;
const H = 360;
const crcTable = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
const crc32 = (bytes: Uint8Array) => (bytes.reduce((c, b) => crcTable[(c ^ b) & 0xff]! ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;
const chunk = (type: string, data: Uint8Array) => {
	const body = new Uint8Array([...Buffer.from(type), ...data]);
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.set(body, 4);
	out.writeUInt32BE(crc32(body), 8 + data.length);
	return out;
};
/** A 640x360 scene that changes with `id`: a sky and floor gradient and a red block that moves. */
function scene(id: number): Uint8Array {
	const raw = Buffer.alloc((W * 3 + 1) * H);
	for (let y = 0; y < H; y++) {
		raw[y * (W * 3 + 1)] = 0;
		for (let x = 0; x < W; x++) {
			const i = y * (W * 3 + 1) + 1 + x * 3;
			const block = Math.abs(x - ((id * 37) % W)) < 40 && Math.abs(y - 200) < 40;
			raw[i] = block ? 220 : y < H / 2 ? 90 : 60 + ((x + id * 3) % 50);
			raw[i + 1] = block ? 40 : y < H / 2 ? 150 + (y % 40) : 110;
			raw[i + 2] = block ? 40 : y < H / 2 ? 230 : 70 + (y % 30);
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(W, 0);
	ihdr.writeUInt32BE(H, 4);
	ihdr.set([8, 2, 0, 0, 0], 8);
	return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())]));
}

let frameId = 1;
const game = {
	async newestFrame() {
		return { id: frameId, png: scene(frameId), ageMsAtFetch: 30, fetchedAtMs: Date.now() };
	},
	async sendInput() {
		setTimeout(() => (frameId += 1), 60);
	},
};

const steerFile = join(tmpdir(), `cache-probe-${process.pid}.steer`);
if (values.steer !== undefined) {
	const { sendSteer } = await import(join(root, "src/steer.ts"));
	setTimeout(() => sendSteer(steerFile, values.steer!), 12_000);
}

const { models, ref } = createEndpointModels(MODEL_SPECS[values.model as "sonnet"], apiKeyFromModelsFile());
const started = Date.now();
const result = await runEpisode({
	storage: new MemoryStorage(),
	models,
	model: ref,
	thinkingLevel: "medium",
	game,
	clock: systemClock,
	steerFile,
	episode: { objective: "walk to the gold block, which is a yellow square somewhere ahead", seconds: Number(values.seconds), maxSteps: Number(values.steps), logPath: "/tmp/cache-probe.jsonl" },
});
if (values.steer !== undefined) {
	for (const entry of result.entries)
		for (const m of entry.model ?? []) {
			if (m.role === "assistant") console.error("assistant:", m.content.map((b: { type: string; text?: string; name?: string; arguments?: unknown }) => (b.type === "text" ? b.text : b.type === "toolCall" ? `${b.name}(${JSON.stringify(b.arguments)})` : "")).join(" "));
			else if (m.role === "user" || m.role === "toolResult") console.error(m.role + ":", typeof m.content === "string" ? m.content : m.content.map((b: { type: string; text?: string }) => (b.type === "text" ? b.text : "[img]")).join(" "));
		}
}
const lines = logLines(result.entries).filter((l: { usage: unknown }) => l.usage !== null);
const sum = (key: string) => lines.reduce((s: number, l: { usage: Record<string, number> }) => s + (l.usage[key] ?? 0), 0);
const n = lines.length;
const read = sum("cache_read_input_tokens") / n;
const write = sum("cache_creation_input_tokens") / n;
const fresh = sum("input_tokens") / n;
console.log(
	JSON.stringify({
		root,
		outcome: result.outcome,
		calls: n,
		seconds: Math.round((Date.now() - started) / 1000),
		cache_read_per_call: Math.round(read),
		cache_write_per_call: Math.round(write),
		uncached_input_per_call: Math.round(fresh),
		hit_ratio: Number((read / (read + write + fresh)).toFixed(3)),
		cache_read_series: lines.map((l: { usage: Record<string, number> }) => l.usage.cache_read_input_tokens),
		cache_write_series: lines.map((l: { usage: Record<string, number> }) => l.usage.cache_creation_input_tokens),
	}),
);
