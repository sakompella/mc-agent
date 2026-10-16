import { expect, test } from "bun:test";
import { bindHost, ownHosts, ownOrigins, parseFeedConfig, parsePort } from "../server/config.ts";

test("the server binds only loopback and tailnet addresses", () => {
	for (const ok of ["127.0.0.1", "127.255.0.9", "::1", "0:0:0:0:0:0:0:1", "100.64.0.1", "100.101.102.103", "100.127.255.255", "fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ab12::9"]) {
		expect(bindHost(ok).isOk()).toBe(true);
	}

	for (const refused of ["0.0.0.0", "::", "192.168.1.10", "100.63.255.255", "100.128.0.1", "10.0.0.1", "fd7a:115c:a1e1::1", "localhost", "example.com", "127.0.0.1.5", "1::2::3", "127.000.0.1"]) {
		expect(bindHost(refused).isErr()).toBe(true);
	}
});

test("a port is an integer from 1 to 65535", () => {
	expect(parsePort("8768").unwrap()).toBe(8768);
	expect(parsePort("65535").unwrap()).toBe(65535);

	for (const refused of ["0", "65536", "-1", "80.5", "1e3", "", "http", "0x50", " 80"]) expect(parsePort(refused).isErr()).toBe(true);
});

test("own origins include the bound address, with brackets for IPv6", () => {
	expect(ownOrigins("fd7a:115c:a1e0::1", 8768)).toEqual(new Set(["http://127.0.0.1:8768", "http://localhost:8768", "http://[fd7a:115c:a1e0::1]:8768"]));
});

test("own hosts are the Host header values of the bound address, with brackets for IPv6", () => {
	expect(ownHosts("100.101.102.103", 8768)).toEqual(new Set(["127.0.0.1:8768", "localhost:8768", "100.101.102.103:8768"]));
	expect(ownHosts("::1", 8768).has("[::1]:8768")).toBe(true);
});

test("the feed config takes the mod's fields, with the token file defaulting under home", () => {
	expect(parseFeedConfig('{"port": 8767}', "/home/u").unwrap()).toEqual({ port: 8767, tokenFile: "/home/u/.local/state/lamo/viewer-feed-token" });
	expect(parseFeedConfig('{"port": 8767, "token_file": "/t/token"}').unwrap()).toEqual({ port: 8767, tokenFile: "/t/token" });
	expect(parseFeedConfig('{"port": 8767, "token_file": "rel/token"}').isErr()).toBe(true);
	expect(parseFeedConfig('{"port": 0}').isErr()).toBe(true);
	expect(parseFeedConfig("not json").isErr()).toBe(true);
});
