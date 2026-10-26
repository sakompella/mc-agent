import { describe, expect, test } from "bun:test";
import { serverOfSet } from "../src/set-server.ts";

describe("the set's server", () => {
	test("comes from tools/src/site.ts, and the environment overrides the set's file", () => {
		const server = serverOfSet({ ...process.env, LAMO_SET: "", MC_SERVER_HOST: "127.0.0.9", MC_SERVER_PORT: "25599" }).unwrap();
		expect(server).toEqual({ host: "127.0.0.9", port: 25599 });
	});

	test("a set without a settings file is an error", () => {
		expect(serverOfSet({ ...process.env, LAMO_SET: "no_such_set" }).isErr()).toBe(true);
	});
});
