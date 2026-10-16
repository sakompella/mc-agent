/**
 * Builds the viewer's block textures and models from the Minecraft 1.21.11 client jar, at build time only.
 * The jar is checked against Mojang's sha1 first. Everything taken from it stays in the gitignored `generated/` directory,
 * which only the viewer server serves, on loopback or the tailnet.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { makeTextureAtlas } from "../vendor/prismarine-viewer/atlas.js";
import { prepareBlocksStates } from "../vendor/prismarine-viewer/modelsBuilder.js";

const VERSION = "1.21.11";

const JAR_SHA1 = "ba2df812c2d12e0219c489c4cd9a5e1f0760f5bd";

const MANIFEST = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";

const GENERATED = join(import.meta.dir, "..", "generated");

const EXTRACTED = join(GENERATED, "jar");

const ASSETS = join(EXTRACTED, "assets", "minecraft");

export const SERVED = join(GENERATED, "mc");

interface ModelJson {
	parent?: string;
	textures?: Partial<Record<string, string | { sprite: string }>>;
	elements?: { faces: Partial<Record<string, { texture: string }>> }[];
}

interface BlockStateJson {
	variants?: Partial<Record<string, { model: string } | { model: string }[]>>;
	multipart?: { apply: { model: string } | { model: string }[] }[];
}

const sha1 = async (path: string): Promise<string> => createHash("sha1").update(await Bun.file(path).bytes()).digest("hex");

async function downloadJar(to: string): Promise<void> {
	const manifest: { versions: { id: string; url: string }[] } = await (await fetch(MANIFEST)).json();
	const entry = manifest.versions.find((v) => v.id === VERSION);

	if (entry === undefined) throw new Error(`${VERSION} is not in Mojang's version manifest`);

	const version: { downloads: { client: { url: string } } } = await (await fetch(entry.url)).json();
	console.log(`downloading ${version.downloads.client.url}`);
	await Bun.write(to, await fetch(version.downloads.client.url));
}

async function verifiedJar(given: string | undefined): Promise<string> {
	const local = join(homedir(), "Library/Application Support/minecraft/versions", VERSION, `${VERSION}.jar`);
	const downloaded = join(GENERATED, `client-${VERSION}.jar`);
	const jar = given ?? [local, downloaded].find((p) => existsSync(p)) ?? downloaded;

	if (given === undefined && !existsSync(jar)) await downloadJar(jar);

	const actual = await sha1(jar);

	if (actual !== JAR_SHA1) throw new Error(`${jar} has sha1 ${actual}, expected ${JAR_SHA1} for ${VERSION}; refusing to use it`);

	return jar;
}

function extract(jar: string): void {
	rmSync(EXTRACTED, { recursive: true, force: true });
	mkdirSync(EXTRACTED, { recursive: true });
	const wanted = ["blockstates", "models/block", "textures/block"].map((dir) => `assets/minecraft/${dir}/*`);
	const unzip = Bun.spawnSync(["unzip", "-q", "-o", jar, ...wanted, "-d", EXTRACTED]);

	if (unzip.exitCode !== 0) throw new Error(`unzip failed: ${unzip.stderr.toString()}`);

	// atlas.js reads textures from `<directory>/blocks`.
	symlinkSync("block", join(ASSETS, "textures", "blocks"));
}

async function readJsonDir<T>(dir: string): Promise<Map<string, T>> {
	const names = readdirSync(dir).filter((f) => f.endsWith(".json"));
	const entries = await Promise.all(names.map(async (f): Promise<[string, T]> => [f.slice(0, -5), await Bun.file(join(dir, f)).json()]));

	return new Map(entries);
}

const modelName = (ref: string): string => ref.replace(/^(minecraft:)?block\//, "");

const textureName = (ref: string | { sprite: string }): string => modelName(ref instanceof Object ? ref.sprite : ref);

function modelRefs(state: BlockStateJson): string[] {
	const variants = Object.values(state.variants ?? {}).flatMap((v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]));
	const parts = (state.multipart ?? []).flatMap((p) => (Array.isArray(p.apply) ? p.apply : [p.apply]));

	return [...variants, ...parts].map((v) => modelName(v.model));
}

/**
 * The texture names a model's faces end up with, or null when the model or one of its parents is missing.
 * Mirrors `getModel` and `prepareModel` in modelsBuilder.js, including faces that name a texture variable without `#`.
 */
function faceTextures(name: string, models: Map<string, ModelJson>, atlas: Set<string>): string[] | null {
	const chain: ModelJson[] = [];

	for (let at: string | undefined = name; at !== undefined; at = chain.at(-1)?.parent) {
		const model = models.get(modelName(at));

		if (model === undefined) return null;
		chain.push(model);
	}

	const textures = new Map<string, string>();

	for (const model of chain.toReversed()) for (const [key, ref] of Object.entries(model.textures ?? {})) if (ref !== undefined) textures.set(key, textureName(ref));

	const elements = chain.find((m) => m.elements !== undefined)?.elements ?? [];

	const resolve = (ref: string): string => {
		let at = !ref.startsWith("#") && !atlas.has(modelName(ref)) && textures.has(ref) ? `#${ref}` : ref;

		for (let hops = 0; at.startsWith("#") && hops < 16; hops++) at = textures.get(at.slice(1)) ?? at;

		return at;
	};

	return elements.flatMap((e) => Object.values(e.faces).flatMap((f) => (f === undefined ? [] : [modelName(resolve(f.texture))])));
}

async function main(): Promise<void> {
	const { values } = parseArgs({ options: { jar: { type: "string" } } });
	const jar = await verifiedJar(values.jar);
	extract(jar);

	const blocksStates = await readJsonDir<BlockStateJson>(join(ASSETS, "blockstates"));
	const blocksModels = await readJsonDir<ModelJson>(join(ASSETS, "models", "block"));
	const atlas = makeTextureAtlas({ directory: join(ASSETS, "textures") });
	const textures = new Set(Object.keys(atlas.json.textures));

	let resolved = 0;
	const unresolvedModels = new Set<string>();
	const missingTextures = new Set<string>();

	for (const state of blocksStates.values()) {
		const faces = modelRefs(state).map((ref) => ({ ref, faces: faceTextures(ref, blocksModels, textures) }));

		for (const { ref, faces: names } of faces) {
			if (names === null) unresolvedModels.add(ref);
			else for (const n of names) if (!textures.has(n)) missingTextures.add(n);
		}

		if (faces.every((f) => f.faces !== null)) resolved++;
	}

	console.log(`blockstates: ${blocksStates.size}, resolved: ${resolved}, unresolved models: ${unresolvedModels.size}, missing textures: ${missingTextures.size}`);

	if (unresolvedModels.size > 0 || missingTextures.size > 0) {
		throw new Error(`cannot build: unresolved models [${[...unresolvedModels].join(", ")}], missing textures [${[...missingTextures].join(", ")}]`);
	}

	const prepared = prepareBlocksStates({ blocksStates: Object.fromEntries(blocksStates), blocksModels: Object.fromEntries(blocksModels) }, atlas);
	mkdirSync(SERVED, { recursive: true });
	await Bun.write(join(SERVED, "atlas.png"), atlas.image);
	await Bun.write(join(SERVED, "blockStates.json"), JSON.stringify(prepared));
	console.log(`atlas: ${atlas.json.width}x${atlas.json.height} px, ${textures.size} textures; wrote ${SERVED}`);
}

if (import.meta.main) await main();
