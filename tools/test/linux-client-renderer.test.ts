import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnvironment, executable, RECORDING, run, type Environment } from "./fake-host.ts";

const LINUX = join(import.meta.dir, "..", "..", "client", "linux");

/** A render node this host does not have, so the default renderer's refusal shows wherever the tests run. */
const ABSENT_NODE = ["199", "198", "197"].find((node) => !existsSync(`/dev/dri/renderD${node}`)) ?? "199";

const scratch: Array<string> = [];

afterEach(() => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A temporary checkout with client/linux/run.sh and in_cage.sh, fake nix, portablemc and Bun, a mod jar and a set file. No cage, no game. */
const checkout = () => {
	const directory = mkdtempSync(join(tmpdir(), "linux-renderer-"));
	const root = join(directory, "checkout");
	const lamo = join(directory, "lamo");
	const calls = join(directory, "calls");
	const fakeBin = join(directory, "bin");
	const tools = join(lamo, "gcroots", "lamo-client", "tools", "bin");

	scratch.push(directory);
	mkdirSync(join(root, "client", "linux"), { recursive: true });

	for (const script of ["run.sh", "in_cage.sh"]) copyFileSync(join(LINUX, script), join(root, "client", "linux", script));

	writeFileSync(join(root, "client", "player_name.txt"), "lamo\n");
	mkdirSync(join(root, "run", "sets"), { recursive: true });
	writeFileSync(join(root, "run", "sets", "lamo_b.env"), "MC_PLAYER=lamo_b\nMC_CLIENT_PORT=8767\nMC_CLIENT_RENDERER=llvmpipe\n");
	mkdirSync(join(root, "mod", "build", "libs"), { recursive: true });
	writeFileSync(join(root, "mod", "build", "libs", "lamo-0.1.0.jar"), "");
	executable(join(fakeBin, "nix"), RECORDING);

	for (const tool of ["portablemc", "bun"]) executable(join(tools, tool), RECORDING);

	const env: Environment = { ...cleanEnvironment(), LAMO: lamo, CALLS: calls, PATH: `${fakeBin}:${process.env["PATH"] ?? ""}` };
	const launcher = (args: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}) => run(["bash", join(root, "client", "linux", "run.sh"), ...args], { ...env, ...extra });
	const recorded = (): ReadonlyArray<string> => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);

	return { directory, root, lamo, tools, env, launcher, recorded };
};

/** A port nothing listens on, so run's check for a second client's bridge passes whatever runs on this host. */
const freePort = (): string => {
	const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
	const { port } = server;

	server.stop(true);

	return String(port);
};

test("the renderer is the render node unless --renderer or the set's MC_CLIENT_RENDERER asks for llvmpipe, and nothing else is taken", () => {
	const host = checkout();

	const renderer = (args: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}) => {
		const body = `ROOT=${host.root}; source <(sed -n '/^die()/p; /^load_set()/,/^}/p; /^parse_set()/,/^}/p' ${join(host.root, "client", "linux", "run.sh")}); parse_set "$@"; echo "$RENDERER"`;
		const ran = run(["bash", "-c", body, "parse", ...args], { ...host.env, ...extra });

		return [ran.code, ran.stdout.trim()];
	};

	expect(renderer([])).toEqual([0, "node"]);
	expect(renderer(["--renderer", "llvmpipe"])).toEqual([0, "llvmpipe"]);
	expect(renderer(["--set", "lamo_b"])).toEqual([0, "llvmpipe"]);
	expect(renderer([], { LAMO_SET: "lamo_b" })).toEqual([0, "llvmpipe"]);
	expect(renderer(["--set", "lamo_b", "--renderer", "node"])).toEqual([0, "node"]);
	expect(renderer(["--renderer", "node", "--set", "lamo_b"])).toEqual([0, "node"]);
	expect(renderer([], { MC_CLIENT_RENDERER: "llvmpipe" })).toEqual([0, "node"]);

	for (const value of ["gpu", "LLVMPIPE", "llvmpipe ", "software"]) {
		expect([value, host.launcher(["start", "--world", "w", "--renderer", value]).code]).toEqual([value, 2]);
		expect(existsSync(join(host.root, "run", "client"))).toBe(false);
	}
});

test("without a render node the default renderer is refused before anything is built, and llvmpipe builds the tools and the pinned Mesa instead", () => {
	const host = checkout();
	const refused = host.launcher(["prepare", "--node", ABSENT_NODE]);

	expect([refused.code, refused.stderr.trim()]).toEqual([2, `no render node /dev/dri/renderD${ABSENT_NODE}`]);
	expect(host.recorded()).toEqual([]);

	const prepared = host.launcher(["prepare", "--node", ABSENT_NODE, "--renderer", "llvmpipe"]);
	const nix = host.recorded().filter((call) => call.startsWith("nix "));

	expect([prepared.code, prepared.stderr]).toEqual([0, ""]);
	expect(nix).toHaveLength(2);
	expect(nix[0]).toContain(`--out-link ${join(host.lamo, "gcroots", "lamo-client")} --expr`);
	expect(nix[1]).toMatch(new RegExp(`--out-link ${join(host.lamo, "gcroots", "lamo-client-mesa")} github:NixOS/nixpkgs/[0-9a-f]{40}#mesa\\.out$`));
	expect(host.recorded().some((call) => call.startsWith("bun ") && call.includes("setup-instances.ts"))).toBe(true);
});

test("run hands cage a render node by default, and with llvmpipe the pixman renderer, no render node, and the pinned Mesa for XWayland and the game", () => {
	const host = checkout();
	const seen = join(host.directory, "cage-env");

	for (const name of ["lamo", "lamo_b"]) mkdirSync(join(host.root, "run", "client", name), { recursive: true });
	executable(
		join(host.tools, "cage"),
		`#!/bin/sh\necho "$WLR_RENDERER \${WLR_RENDER_DRM_DEVICE:-none} \${LAMO_CLIENT_MESA:-none} \${LIBGL_DRIVERS_PATH:-none} \${XWAYLAND_NO_GLAMOR:-none}" > '${seen}'\n`,
	);

	const cage = (args: ReadonlyArray<string>) => {
		const ran = host.launcher(["run", "--world", "w", "--port", freePort(), ...args]);

		return [ran.code, readFileSync(seen, "utf8").trim()];
	};

	const mesa = join(host.lamo, "gcroots", "lamo-client-mesa");
	const software = `pixman none ${mesa} ${mesa}/lib/dri 1`;

	expect(cage(["--node", "129"])).toEqual([0, "gles2 /dev/dri/renderD129 none none none"]);
	expect(cage(["--node", "129", "--renderer", "llvmpipe"])).toEqual([0, software]);
	expect(cage(["--name", "lamo_b", "--set", "lamo_b"])).toEqual([0, software]);
});

test("inside cage the game takes the system Mesa by default, and the given Mesa's software GL with LAMO_CLIENT_MESA", () => {
	const host = checkout();
	const tools = join(host.directory, "fake-tools");
	const log = join(host.directory, "game.log");

	for (const command of ["wlr-randr", "xdotool"]) executable(join(tools, "bin", command), "#!/bin/sh\nexit 0\n");

	const game = (extra: Readonly<Record<string, string>>) => {
		const shown = 'echo "$LD_LIBRARY_PATH ${__GLX_VENDOR_LIBRARY_NAME:-none} ${LIBGL_ALWAYS_SOFTWARE:-none} ${GALLIUM_DRIVER:-none}"';
		const ran = run(["bash", join(host.root, "client", "linux", "in_cage.sh"), log, "sh", "-c", shown], { ...host.env, LAMO_TOOLS: tools, LAMO_CLIENT_RESOLUTION: "854x480", ...extra });

		return [ran.code, readFileSync(log, "utf8").trim()];
	};

	expect(game({})).toEqual([0, `/run/opengl-driver/lib:${tools}/lib none none none`]);
	expect(game({ LAMO_CLIENT_MESA: "/m" })).toEqual([0, `/m/lib:${tools}/lib mesa 1 llvmpipe`]);
});
