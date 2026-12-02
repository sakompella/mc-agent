import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { writePlists } from "../mc-plists.ts";
import { DEFAULT_SET, Sets } from "../site.ts";
import type { ClientSide } from "./client.ts";
import { bridgeGet } from "./game.ts";
import { chomp, err, Exit, must, out, run } from "./process.ts";
import { type McSet, required } from "./settings.ts";

/** The launchd label of the set's `role` job: dev.lamo.mc.client for the default set, dev.lamo.mc.NAME.client for another. */
export const label = (set: McSet, role: string): string => (set.name === DEFAULT_SET ? `dev.lamo.mc.${role}` : `dev.lamo.mc.${set.name}.${role}`);

/** The client's LaunchAgent in this user's GUI domain. */
const launchAgent = (set: McSet) => {
	const job = label(set, "client");
	const domain = `gui/${process.getuid?.() ?? 0}`;
	const target = `${domain}/${job}`;
	const link = join(set.env["HOME"] ?? homedir(), "Library", "LaunchAgents", `${job}.plist`);
	const launchctl = (...args: ReadonlyArray<string>) => ["launchctl", ...args];
	const printed = () => run(launchctl("print", target), { env: set.env, stdout: "pipe", stderr: "ignore" });
	const loaded = async (): Promise<boolean> => (await printed()).code === 0;

	return {
		target,
		printed,
		pid: async (): Promise<string> =>
			(await printed()).stdout
				.split("\n")
				.flatMap((line) => (line.startsWith("\tpid = ") ? [line.split(/\s+/)[3] ?? ""] : []))
				.join("\n"),
		load: async (): Promise<void> => {
			mkdirSync(join(link, ".."), { recursive: true });
			rmSync(link, { force: true });
			symlinkSync(join(set.root, "run", "launchd", `${job}.plist`), link);

			if (!(await loaded())) await must(launchctl("bootstrap", domain, link), { env: set.env, stdout: "inherit" });
		},
		unload: async (): Promise<void> => {
			if (await loaded()) await run(launchctl("bootout", target), { env: set.env });

			rmSync(link, { force: true });
		},
		kickstart: async (): Promise<void> => void (await must(launchctl("kickstart", "-k", target), { env: set.env, stdout: "inherit" })),
	};
};

const listening = (port: string): Promise<boolean> =>
	new Promise((answer) => {
		const socket = net.createConnection({ host: "127.0.0.1", port: Number(port) });

		socket.once("connect", () => (socket.destroy(), answer(true)));
		socket.once("error", () => answer(false));
	});

/** The plist of the set's LaunchAgent, written as tools/src/mc-plists.ts writes it. */
const writeAgentPlist = async (set: McSet): Promise<void> => {
	const failure = await writePlists(set.root, process.execPath).pipe(
		Effect.provide(Sets.layer(set.root, set.env)),
		Effect.provide(BunServices.layer),
		Effect.match({ onSuccess: (): string | undefined => undefined, onFailure: (failed) => failed.message }),
		Effect.runPromise,
	);

	if (failure !== undefined) throw new Exit(1, failure);
};

/** A client on this Mac as a LaunchAgent under the guard. A named set's client has its own instance and run files below run/client/PLAYER. */
export const launchdClient = (set: McSet): ClientSide => {
	const agent = launchAgent(set);
	const named = set.name !== DEFAULT_SET;
	const port = set.value("MC_CLIENT_PORT") || "8766";
	const tokenFile = set.value("MC_CLIENT_TOKEN_FILE");
	const runDir = named ? join(set.root, "run", "client", set.player) : join(set.root, "run");
	const running = async (): Promise<boolean> => (await agent.pid()) !== "";

	const client: ClientSide = {
		where: "launchd",
		bridgeWhere: `http://127.0.0.1:${port} (token: ${tokenFile || join(set.root, "run", "bridge-token")})`,
		runDir,
		guarded: true,
		prepare: async () => {
			if (await running()) return;

			if (named) {
				await must(["uptime"], { env: set.env, stdout: "inherit" });
				out(`${(await must(["memory_pressure"], { env: set.env })).trimEnd().split("\n").at(-1) ?? ""}\n`);

				const instance = ["--instance", "sodium-min", "--dest", join(runDir, "instance"), "--port", required(set, "MC_CLIENT_PORT"), "--token-file", required(set, "MC_CLIENT_TOKEN_FILE")];

				await must(["nice", "-n", "10", process.execPath, join(set.root, "tools", "src", "setup-instances.ts"), ...instance], { env: set.env, stdout: "inherit" });
			}

			await writeAgentPlist(set);
		},
		start: async () => {
			if (await running()) return out("client already running\n");

			if (await listening(port)) {
				const pid = chomp((await run(["lsof", "-nP", `-tiTCP:${port}`, "-sTCP:LISTEN"], { env: set.env, stdout: "pipe", stderr: "ignore" })).stdout);

				err(`BridgePortInUse: set ${set.name} port ${port}${pid ? ` PID ${pid}` : ""}; refusing to start another client\n`);

				throw new Exit(1);
			}

			await agent.load();
			await agent.kickstart();
		},
		stop: () => agent.unload(),
		restart: async () => {
			if (!named) return agent.kickstart();

			await client.stop();
			await client.prepare();
			await client.start();
		},
		state: async () => {
			const printed = await agent.printed();
			const lines = printed.stdout.split("\n").filter((line) => /^\s(state|pid|last exit code|runs) =/.test(line));

			out(printed.code === 0 && lines.length > 0 ? `${lines.join("\n")}\n` : "  not loaded\n");
		},
		tail: async (follow) => (await run(["tail", "-n", "20", ...(follow ? ["-F"] : []), join(runDir, "logs", "client.log")], { env: set.env })).code,
		health: () => bridgeGet(`http://127.0.0.1:${port}/health`, tokenFile || join(runDir, "bridge-token")),
	};

	return client;
};
