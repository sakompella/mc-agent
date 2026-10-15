import { describe, expect, test } from "bun:test";
import { parseSiteEnv, serverFrom } from "../src/site-env.ts";

const SITE_ENV = `# comment
MC_SERVER_HOST=100.64.0.7          # server address
MC_SERVER_PORT="25570"
MC_RCON_PASSWORD='not a real secret'
m5_ssh() { ssh user@vm "ssh mac-b-host $(printf %q "$1")"; }
`;

describe("run/site.env", () => {
	test("reads plain KEY=value lines, with comments and quotes, and skips the rest", () => {
		const values = parseSiteEnv(SITE_ENV);
		expect(values.get("MC_SERVER_HOST")).toBe("100.64.0.7");
		expect(values.get("MC_SERVER_PORT")).toBe("25570");
		expect(values.get("MC_RCON_PASSWORD")).toBe("not a real secret");
		expect(values.size).toBe(3);
	});

	test("the server comes from the file, and the environment overrides it", () => {
		const file = parseSiteEnv(SITE_ENV);
		expect(serverFrom(file, {}).unwrap()).toEqual({ host: "100.64.0.7", port: 25570 });
		expect(serverFrom(file, { MC_SERVER_HOST: "127.0.0.1" }).unwrap()).toEqual({ host: "127.0.0.1", port: 25570 });
	});

	test("with nothing set the server is a local one", () => {
		expect(serverFrom(new Map(), {}).unwrap()).toEqual({ host: "127.0.0.1", port: 25565 });
	});

	test("a bad port is an error", () => {
		expect(serverFrom(new Map(), { MC_SERVER_PORT: "http" }).isErr()).toBe(true);
		expect(serverFrom(new Map(), { MC_SERVER_PORT: "70000" }).isErr()).toBe(true);
	});

	test("the server carries no other setting from the file", () => {
		const server = serverFrom(parseSiteEnv(SITE_ENV), {}).unwrap();
		expect(JSON.stringify(server)).not.toContain("secret");
	});
});
