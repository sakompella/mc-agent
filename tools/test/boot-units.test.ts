import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { installUnits, instancesOf, type Manager, unitFiles } from "../src/boot-units.ts";
import { parseSettings, Sets } from "../src/site.ts";
import { fixtureCheckout } from "../src/testing/fixture-checkout.ts";
import { cleanEnvironment, run } from "./fake-host.ts";

/** The words of a systemd command line, as systemd.syntax(7) reads them with `%%` and `$$` unescaped: a quoted word may hold blanks and C escapes. */
const systemdWords = (text: string): ReadonlyArray<string> => {
	const words: Array<string> = [];
	let current: string | undefined;
	let quoted = false;

	for (let at = 0; at < text.length; at += 1) {
		const char = text.charAt(at);

		if (quoted && char === "\\") {
			at += 1;
			current += text.charAt(at);
		} else if (char === '"') {
			quoted = !quoted;
			current ??= "";
		} else if (!quoted && char === " ") {
			if (current !== undefined) words.push(current);

			current = undefined;
		} else if ((char === "%" || char === "$") && text.charAt(at + 1) === char) {
			at += 1;
			current = (current ?? "") + char;
		} else {
			current = (current ?? "") + char;
		}
	}

	return current === undefined ? words : [...words, current];
};

const ROOT_WITH_BLANKS = '/home/a b/check$out%1/"x"';

const ENV_FILE = "/home/a/lamo/env.sh";

const hostUnits = (envFile: string | undefined) => unitFiles({ root: "/srv/lamo", envFile, viewerHosts: ["127.0.0.1", "100.1.2.3"] });

const execLines = (name: string, envFile: string | null = ENV_FILE): ReadonlyArray<string> =>
	(hostUnits(envFile ?? undefined).find((file) => file.name === name)?.text ?? "").split("\n").filter((line) => line.startsWith("Exec"));

test("the root of a checkout comes back from a unit's command line however it is spelled", () => {
	hegel.test((tc) => {
		const root = tc.draw(gs.text({ minSize: 1, maxSize: 12, alphabet: 'ab /%$"\\_-.' }).map((tail) => `/${tail}`));
		const files = unitFiles({ root, envFile: undefined, viewerHosts: ["127.0.0.1"] });
		const exec = files.flatMap((file) => file.text.split("\n")).filter((line) => line.startsWith("ExecStart=") && line.includes("mc.sh") && line.includes("--set"));

		const directories = files.flatMap((file) => file.text.split("\n")).filter((line) => line.startsWith("WorkingDirectory="));

		// systemd takes the whole value as the path: quotes would be part of it, and only `%` is escaped.
		for (const line of directories) expect(line.slice(line.indexOf("=") + 1).replaceAll("%%", "%")).toBe(root);
		expect(directories).toHaveLength(files.filter((file) => file.name.endsWith(".service")).length);

		for (const line of exec) expect(systemdWords(line.slice(line.indexOf("=") + 1))).toEqual(["/usr/bin/env", join(root, "tools", "mc.sh"), "--set", "%i", expect.any(String)]);
	});
});

test("every command of a unit starts with an absolute path, so systemd needs no PATH to find it", () => {
	for (const envFile of [undefined, "/home/a/lamo/env.sh"]) {
		for (const file of unitFiles({ root: ROOT_WITH_BLANKS, envFile, viewerHosts: [] })) {
			for (const line of file.text.split("\n").filter((each) => each.startsWith("Exec"))) {
				const [first = ""] = systemdWords(line.slice(line.indexOf("=") + 1));

				expect(first.startsWith("/")).toBe(true);
			}
		}
	}
});

test("with an environment file each command is sourced through with-env.sh; without one it runs as it is", () => {
	expect(execLines("lamo-client@.service")).toEqual([
		"ExecStartPre=/srv/lamo/tools/with-env.sh /home/a/lamo/env.sh /srv/lamo/client/linux/run.sh prepare --set %i",
		"ExecStart=/srv/lamo/tools/with-env.sh /home/a/lamo/env.sh /srv/lamo/client/linux/run.sh run --set %i",
	]);
	expect(execLines("lamo-client@.service", null)[1]).toBe("ExecStart=/usr/bin/env /srv/lamo/client/linux/run.sh run --set %i");
});

test("the server unit is up once Paper has finished loading, and a stop that Paper answers with 143 is not a failure", () => {
	const unit = hostUnits(ENV_FILE).find((file) => file.name === "lamo-server@.service")?.text ?? "";

	expect(execLines("lamo-server@.service")).toEqual([
		"ExecStart=/srv/lamo/tools/with-env.sh /home/a/lamo/env.sh /srv/lamo/tools/mc.sh --set %i run-server",
		"ExecStartPost=/srv/lamo/tools/with-env.sh /home/a/lamo/env.sh /srv/lamo/tools/mc.sh --set %i wait-server",
	]);
	expect(unit).toContain("SuccessExitStatus=143");
	expect(unit).toContain("Restart=on-failure");
});

test("the recording proxy stops cleanly on SIGTERM, which Effect's runtime answers with 130", () => {
	expect(hostUnits(ENV_FILE).find((file) => file.name === "lamo-replay@.service")?.text).toContain("SuccessExitStatus=130 143");
});

test("a set's client starts after its server and restarts with it, but does not pull it in", () => {
	const unit = hostUnits(ENV_FILE).find((file) => file.name === "lamo-client@.service")?.text ?? "";

	expect(unit).toContain("After=lamo-server@%i.service");
	expect(unit).toContain("PartOf=lamo-server@%i.service");
	expect(unit).not.toMatch(/^(Requires|Wants|BindsTo)=/m);
});

test("a client restarts on any exit, so a hung JVM that the mod's tick watchdog halts (#262) or a clean quit comes back; the other units restart on failure only", () => {
	const restarts = Object.fromEntries(hostUnits(ENV_FILE).map((file) => [file.name, file.text.split("\n").filter((each) => each.startsWith("Restart="))]));

	expect(restarts).toEqual({
		"lamo-server@.service": ["Restart=on-failure"],
		"lamo-client@.service": ["Restart=always"],
		"lamo-replay@.service": ["Restart=on-failure"],
		"lamo-tunnel@.service": ["Restart=on-failure"],
		"lamo-idle.service": [],
		"lamo-idle.timer": [],
		"lamo-viewer.service": ["Restart=on-failure"],
	});
});

test("servers and clients get CPUWeight=400, the tunnel and the viewer the default", () => {
	const weighted = hostUnits(ENV_FILE)
		.filter((file) => file.text.includes("CPUWeight=400"))
		.map((file) => file.name);

	expect(weighted).toEqual(["lamo-server@.service", "lamo-client@.service"]);
});

test("the viewer listens on every address it is given", () => {
	expect(execLines("lamo-viewer.service")).toEqual([
		"ExecStart=/srv/lamo/tools/with-env.sh /home/a/lamo/env.sh nix develop --command bun run-viewer/src/server/main.ts --host 127.0.0.1 --host 100.1.2.3",
	]);
});

const settingsOf = (text: string) => Effect.runSync(parseSettings("x", "x.env", text));

test("a set gets a server where its server runs, a client where its client runs, and a tunnel when that is a Mac", () => {
	expect(instancesOf("lamo", settingsOf("MC_SERVER_HOST=1.2.3.4\n"))).toEqual(["lamo-server@lamo.service", "lamo-client@lamo.service"]);
	expect(instancesOf("lamo_c", settingsOf('MC_CLIENT_PORT=8768\nMC_CLIENT_PLATFORM=Darwin\nMC_CLIENT_SSH="ssh mac"\n'))).toEqual(["lamo-server@lamo_c.service", "lamo-tunnel@lamo_c.service"]);
	expect(instancesOf("far", settingsOf('MC_SERVER_SSH="ssh host"\nMC_CLIENT_PORT=8768\nMC_CLIENT_SSH="ssh linux"\n'))).toEqual([]);
	expect(instancesOf("lamo", settingsOf("MC_REPLAY_PORT=35565\n"))).toEqual(["lamo-server@lamo.service", "lamo-replay@lamo.service", "lamo-client@lamo.service"]);
	expect(instancesOf("far", settingsOf('MC_SERVER_SSH="ssh host"\nMC_REPLAY_PORT=35565\nMC_CLIENT_PORT=8768\n'))).toEqual(["lamo-client@far.service"]);
	expect(instancesOf("far", settingsOf('MC_SERVER_SSH="ssh host"\nMC_CLIENT_PORT=8768\n'))).toEqual(["lamo-client@far.service"]);
	expect(instancesOf("lamo_e2", settingsOf('MC_PLAYER_OF=lamo_e\nMC_CLIENT_PORT=8768\nMC_CLIENT_PLATFORM=Darwin\nMC_CLIENT_SSH="ssh mac"\n'))).toEqual(["lamo-tunnel@lamo_e2.service"]);
});

test("a named set without MC_CLIENT_PORT is a server only: it gets its server and recording proxy, and neither a client nor a tunnel", () => {
	expect(instancesOf("lamo_f", settingsOf("MC_PLAYER=lamo_f\nMC_REPLAY_PORT=35571\n"))).toEqual(["lamo-server@lamo_f.service", "lamo-replay@lamo_f.service"]);
	expect(instancesOf("lamo_f", settingsOf('MC_CLIENT_PLATFORM=Darwin\nMC_CLIENT_SSH="ssh mac"\n'))).toEqual(["lamo-server@lamo_f.service"]);
});

test("install writes the unit files, reloads the user manager, then enables the viewer and each set's instances but not the idle timer, and starts nothing", async () => {
	const root = fixtureCheckout(
		new Map([
			["run/site.env", "MC_SERVER_HOST=10.0.0.1\n"],
			["run/sets/lamo_c.env", 'MC_CLIENT_PORT=8773\nMC_CLIENT_PLATFORM=Darwin\nMC_CLIENT_SSH="ssh mac"\n'],
		]),
	);

	const directory = mkdtempSync(join(tmpdir(), "units-"));
	const calls: Array<ReadonlyArray<string>> = [];
	const manager: Manager = { systemctl: (args) => Effect.sync(() => void calls.push(args)) };
	const plan = { root: "/srv/lamo", envFile: undefined, viewerHosts: ["127.0.0.1"] };

	const instances = await installUnits(plan, directory, manager).pipe(Effect.provide(Sets.layer(root, {})), Effect.provide(BunServices.layer), Effect.runPromise);

	expect(readdirSync(directory).toSorted()).toEqual([
		"lamo-client@.service",
		"lamo-idle.service",
		"lamo-idle.timer",
		"lamo-replay@.service",
		"lamo-server@.service",
		"lamo-tunnel@.service",
		"lamo-viewer.service",
	]);
	expect(unitFiles(plan).map((file) => readFileSync(join(directory, file.name), "utf8"))).toEqual(unitFiles(plan).map((file) => file.text));
	expect(instances).toEqual([
		"lamo-server@lamo.service",
		"lamo-client@lamo.service",
		"lamo-server@lamo_b.service",
		"lamo-client@lamo_b.service",
		"lamo-server@lamo_c.service",
		"lamo-tunnel@lamo_c.service",
	]);
	expect(calls).toEqual([["daemon-reload"], ["enable", "lamo-viewer.service", ...instances]]);
});

test.skipIf(Bun.which("systemd-analyze") === null)("systemd reads the unit files of a checkout whose path has blanks and quotes", () => {
	const directory = mkdtempSync(join(tmpdir(), "units-"));
	const files = unitFiles({ root: ROOT_WITH_BLANKS, envFile: undefined, viewerHosts: ["127.0.0.1"] });

	for (const file of files) writeFileSync(join(directory, file.name), file.text);

	const verified = run(["systemd-analyze", "--user", "verify", ...files.map((file) => join(directory, file.name))], cleanEnvironment());

	expect(verified.stderr.split("\n").filter((line) => /Invalid|Unknown|Failed to parse|Unbalanced/.test(line))).toEqual([]);
});
