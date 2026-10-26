import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const MOD_KEYS = ["spark", "sodium", "lithium", "fabric-api", "kotlin"];

/** The mod jars of a fixture client, by key: file name, content and SHA-512. */
export const fixtureMods = (url: (file: string) => string = () => "http://unused.invalid/mod.jar") =>
	Object.fromEntries(
		MOD_KEYS.map((key) => {
			const file = `${key}-1.0.jar`;
			const content = `the jar of ${key}`;

			return [key, { file, url: url(file), sha512: createHash("sha512").update(content).digest("hex"), content }] as const;
		}),
	);

/** A checkout's root with client/mods.json for `mods`, the real options template, the bridge jar, and (when `cached`) every mod in client/_mods_cache. */
export const fixtureClient = (mods = fixtureMods(), cached = true): string => {
	const root = mkdtempSync(join(tmpdir(), "client-"));

	const put = (path: string, data: string | Uint8Array): void => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), data);
	};

	put("client/mods.json", JSON.stringify(Object.fromEntries(Object.entries(mods).map(([key, { file, url, sha512 }]) => [key, { file, url, sha512 }]))));
	mkdirSync(join(root, "client"), { recursive: true });
	copyFileSync(resolve(import.meta.dir, "..", "..", "..", "client", "options.template.txt"), join(root, "client", "options.template.txt"));
	put("mod/build/libs/lamo-0.1.0.jar", "bridge jar");

	if (cached) for (const mod of Object.values(mods)) put(`client/_mods_cache/${mod.file}`, mod.content);

	return root;
};
