import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { clientAgent, writePlists } from "../src/mc-plists.ts";
import { plist } from "../src/plist.ts";
import { Sets } from "../src/site.ts";
import { fixtureCheckout } from "../src/testing/fixture-checkout.ts";

test("a property list is the XML plistlib writes: sorted keys, tabs, escaped text, integers and booleans", () => {
	expect(plist({ b: ["x & <y>", 60], a: false, c: {} })).toBe(
		[
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
			'<plist version="1.0">',
			"<dict>",
			"\t<key>a</key>",
			"\t<false/>",
			"\t<key>b</key>",
			"\t<array>",
			"\t\t<string>x &amp; &lt;y&gt;</string>",
			"\t\t<integer>60</integer>",
			"\t</array>",
			"\t<key>c</key>",
			"\t<dict/>",
			"</dict>",
			"</plist>",
			"",
		].join("\n"),
	);
});

test("each set's agent has its own label, logs and environment; a named set runs at low priority; none restarts by itself", () => {
	const main = clientAgent("/repo", "lamo", "lamo", "/usr/local/bin/bun");
	const named = clientAgent("/repo", "lamo_c", "lamo_c", "/usr/local/bin/bun");

	expect(main.path).toBe("/repo/run/launchd/dev.lamo.mc.client.plist");
	expect(main.logs).toBe("/repo/run/logs");
	expect(main.plist).toContain("<string>/usr/local/bin/bun</string>\n\t\t<string>/repo/tools/src/client-loop.ts</string>");
	expect(named.path).toBe("/repo/run/launchd/dev.lamo.mc.lamo_c.client.plist");
	expect(named.logs).toBe("/repo/run/client/lamo_c/logs");
	expect(named.plist).toContain("<string>/usr/bin/nice</string>\n\t\t<string>-n</string>\n\t\t<string>10</string>\n\t\t<string>/usr/local/bin/bun</string>");
	expect(named.plist).toContain("<key>LAMO_SET</key>\n\t\t<string>lamo_c</string>");
	expect(named.plist).toContain(`<key>HOME</key>\n\t\t<string>${homedir()}</string>`);
	expect([main.plist, named.plist].some((text) => text.includes("KeepAlive"))).toBe(false);
});

test("the selected set's plist is written into run/launchd and its path is returned", async () => {
	const root = fixtureCheckout();
	const path = await writePlists(root, "/bin/bun").pipe(Effect.provide(Sets.layer(root, { LAMO_SET: "lamo_b" })), Effect.provide(BunServices.layer), Effect.runPromise);

	expect(path).toBe(join(root, "run/launchd/dev.lamo.mc.lamo_b.client.plist"));
	expect(readFileSync(path, "utf8")).toContain(`<string>${join(root, "run/client/lamo_b/logs/client.out")}</string>`);
	expect(statSync(path).mode & 0o777).toBe(0o644);
	expect(statSync(join(root, "run/client/lamo_b/logs")).isDirectory()).toBe(true);
});
