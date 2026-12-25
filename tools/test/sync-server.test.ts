import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnvironment, executable, run, type Environment } from "./fake-host.ts";
import { BLUEMAP_SHA256, COREPROTECT_SHA256, modeOf, PAPER_SHA256, REPO, removeTemporaries, SITE, siteEnv, temporary } from "./server-run-sh-fixture.ts";

afterEach(removeTemporaries);

/**
 * tools/mc.sh sync-server in a temporary git checkout: the tracked server/, mc.sh and tools/src/ with this checkout's dependencies, a fake gradlew and curl,
 * and a fake ssh that runs its command in a stand-in server home that has neither the checkout nor its dependencies.
 */
const syncing = () => {
	const directory = temporary();
	const [root, home, bin, calls, tools] = [join(directory, "checkout"), join(directory, "serverhome"), join(directory, "bin"), join(directory, "calls.log"), join(directory, "tools")];
	const tracked = run(["git", "ls-files", "-z", "server", "tools/src", "tools/mc.sh"], cleanEnvironment(), REPO).stdout.split("\0");

	writeFileSync(calls, "");
	mkdirSync(home);

	for (const name of tracked.filter((each) => each !== "")) {
		mkdirSync(join(root, name, ".."), { recursive: true });
		cpSync(join(REPO, name), join(root, name));
	}

	symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"));
	symlinkSync(join(REPO, "tools", "node_modules"), join(root, "tools", "node_modules"));
	mkdirSync(join(root, "client"));
	writeFileSync(join(root, "client", "player_name.txt"), "lamo\n");
	executable(
		join(root, "server-plugin", "lamo-telemetry", "gradlew"),
		'#!/bin/sh\necho "gradlew JAVA_HOME=$JAVA_HOME" >> "$CALLS"\nmkdir -p build/libs && echo plugin-jar > build/libs/lamo-telemetry.jar\n',
	);
	run(["sh", "-c", "git init -q && git add -A"], cleanEnvironment(), root);
	executable(join(bin, "curl"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo jar > "$2"; shift; done\n');

	for (const tool of ["sha256sum", "shasum"]) {
		executable(
			join(bin, tool),
			`#!/bin/sh\ncase "$*" in *paper-1.21.11*) echo "${PAPER_SHA256}  $*" ;; *CoreProtect*) echo "${COREPROTECT_SHA256}  $*" ;; *bluemap*) echo "${BLUEMAP_SHA256}  $*" ;; *) exec ${Bun.which(tool) ?? "false"} "$@" ;; esac\n`,
		);
	}

	mkdirSync(tools);
	symlinkSync(process.execPath, join(tools, "bun"));
	executable(join(bin, "nix"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = --out-link ] && link=$2; shift; done\nmkdir -p "$link" && ln -sfn '${tools}' "$link/bin"\n`);
	executable(join(bin, "ssh"), `#!/bin/sh\necho "ssh $*" >> "$CALLS"\nshift\ncd '${home}' && exec bash -c "$*"\n`);

	const env = (): Environment => ({ ...cleanEnvironment(), PATH: `${bin}:${process.env["PATH"] ?? ""}`, CALLS: calls, HOME: directory });

	const mc = (args: ReadonlyArray<string>, settings: string) => {
		mkdirSync(join(root, "run"), { recursive: true });
		writeFileSync(join(root, "run", "site.env"), settings);

		return run(["bash", join(root, "tools", "mc.sh"), ...args], env());
	};

	return { directory, root, home, calls, env, mc };
};

const localSettings = (serverDir: string): string => `${siteEnv(SITE)}MC_SERVER_DIR=${serverDir}\n`;

const OVER_SSH = `${siteEnv(SITE)}MC_SERVER_SSH="ssh user@host"\nMC_SERVER_DIR=mc-server\n`;

test("sync-server on this host builds the given directory, or by default the server directory of MC_SERVER_DIR", () => {
	const checkout = syncing();
	const target = join(checkout.directory, "scratch dir", "server");
	const sync = checkout.mc(["sync-server", target], localSettings(checkout.root));

	expect(sync.code).toBe(0);
	expect(readFileSync(join(target, "plugins", "lamo-telemetry.jar"), "utf8")).toBe("plugin-jar\n");
	expect(readFileSync(join(target, "plugins", "LamoTelemetry", "player_name.txt"), "utf8")).toBe("lamo\n");
	expect(readFileSync(join(target, "server.properties"), "utf8")).toContain("rcon.port=25576");
	expect(existsSync(join(checkout.root, "server", "server.properties"))).toBe(false);

	const elsewhere = join(checkout.directory, "elsewhere");

	expect(checkout.mc(["sync-server"], localSettings(elsewhere)).code).toBe(0);
	expect(existsSync(join(elsewhere, "server", "server.properties"))).toBe(true);
}, 60_000);

test("sync-server builds the plugin on the server's own JDK, so a shell without JAVA_HOME needs none, and keeps a JAVA_HOME it is given", () => {
	const checkout = syncing();
	const target = join(checkout.directory, "server");
	const withoutJavaHome = { ...checkout.env() };

	delete withoutJavaHome["JAVA_HOME"];

	const mc = (extra: Environment) => run(["bash", join(checkout.root, "tools", "mc.sh"), "sync-server", target], { ...withoutJavaHome, ...extra });

	checkout.mc(["status"], localSettings(checkout.root));

	expect(mc({}).code).toBe(0);
	expect(mc({ JAVA_HOME: "/given/jdk" }).code).toBe(0);
	expect(
		readFileSync(checkout.calls, "utf8")
			.split("\n")
			.filter((call) => call.startsWith("gradlew")),
	).toEqual([`gradlew JAVA_HOME=${checkout.root}/server/.nix/jdk21_headless`, "gradlew JAVA_HOME=/given/jdk"]);
}, 60_000);

test("run.sh setup takes the ports and the password from the environment over run/site.env", () => {
	const checkout = syncing();
	const second = join(checkout.directory, "second");

	mkdirSync(join(checkout.root, "run"));
	writeFileSync(join(checkout.root, "run", "site.env"), siteEnv(SITE));

	const setup = run(["bash", join(checkout.root, "server", "run.sh"), "setup"], {
		...checkout.env(),
		MC_SERVER_PORT: "25666",
		MC_RCON_PORT: "25676",
		MC_RCON_PASSWORD: "other-secret",
		SERVER_DIR: second,
	});

	const written = readFileSync(join(second, "server.properties"), "utf8");

	expect(setup.code).toBe(0);

	for (const line of ["server-port=25666", "rcon.port=25676", "rcon.password=other-secret", `server-ip=${SITE.MC_SERVER_HOST}`]) expect(written).toContain(line);
}, 60_000);

test("over ssh, sync-server refuses a directory the server does not run in", () => {
	const checkout = syncing();
	const sync = checkout.mc(["sync-server", "/tmp/elsewhere"], OVER_SSH);

	expect(sync.code).toBe(2);
	expect(sync.stderr).toContain("over ssh the server directory is mc-server/server");
	expect(readFileSync(checkout.calls, "utf8")).toBe("");
});

test("over ssh, sync-server copies server/ and the setup bundle, and setup runs there with Bun alone", () => {
	const checkout = syncing();
	const sync = checkout.mc(["sync-server"], OVER_SSH);
	const server = join(checkout.home, "mc-server");

	expect(sync.code).toBe(0);
	expect(modeOf(join(server, "server", "run.sh")) & 0o100).toBe(0o100);
	expect(readdirSync(server).toSorted()).toEqual(["run", "server", "tools"]);
	expect(readdirSync(join(server, "tools", "src"))).toEqual(["setup-server.js"]);
	expect(existsSync(join(server, "server", "plugins", "CoreProtect-CE-24.1.jar"))).toBe(true);
	expect(modeOf(join(server, "run", "site.env"))).toBe(0o600);
	expect(new Set([...readFileSync(join(server, "run", "site.env"), "utf8").matchAll(/^(\w+)=/gm)].map((match) => match[1]))).toEqual(new Set(Object.keys(SITE)));
	expect(readFileSync(join(server, "server", "server.properties"), "utf8")).toContain(`rcon.password=${SITE.MC_RCON_PASSWORD}`);
	expect(readFileSync(join(server, "server", "plugins", "lamo-telemetry.jar"), "utf8")).toBe("plugin-jar\n");
	expect(existsSync(join(checkout.home, ".config"))).toBe(false);

	const overridden = run(["bash", join(checkout.root, "tools", "mc.sh"), "sync-server"], { ...checkout.env(), MC_SERVER_PORT: "25600", MC_MAX_PLAYERS: "7" });

	expect(overridden.code).toBe(0);
	expect(readFileSync(join(server, "run", "site.env"), "utf8")).toMatch(/^MC_SERVER_PORT=25600$[^]*^MC_MAX_PLAYERS=7$/m);
}, 60_000);

test("sync-server of a named set builds its server from its own settings file", () => {
	const checkout = syncing();
	const setDir = join(checkout.directory, "server-b");

	mkdirSync(join(checkout.root, "run", "sets"), { recursive: true });
	writeFileSync(
		join(checkout.root, "run", "sets", "lamo_b.env"),
		`${siteEnv({ ...SITE, MC_SERVER_PORT: "25666", MC_RCON_PORT: "25676", MC_RCON_PASSWORD: "set-b-secret" })}MC_SERVER_DIR=${setDir}\nMC_PLAYER=lamo_b\n`,
	);
	const sync = checkout.mc(["--set", "lamo_b", "sync-server"], localSettings(checkout.root));
	const written = readFileSync(join(setDir, "server", "server.properties"), "utf8");

	expect(sync.code).toBe(0);

	for (const line of ["server-port=25666", "rcon.port=25676", "rcon.password=set-b-secret"]) expect(written).toContain(line);

	expect(JSON.parse(readFileSync(join(setDir, "server", "whitelist.json"), "utf8")).map((entry: { readonly name: string }) => entry.name)).toContain("lamo_b");
	expect(readFileSync(join(setDir, "server", "plugins", "LamoTelemetry", "player_name.txt"), "utf8")).toBe("lamo_b\n");
	expect(existsSync(join(checkout.root, "server", "server.properties"))).toBe(false);
}, 60_000);
