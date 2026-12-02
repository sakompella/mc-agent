import { expect, test } from "bun:test";

const ENTRY = new URL("../../src/app/entry.ts", import.meta.url).pathname;

test("the pages' script bundles for the browser, as the server builds it", async () => {
	const built = await Bun.build({ entrypoints: [ENTRY], target: "browser", splitting: true });

	expect(built.success, built.logs.map(String).join("\n")).toBe(true);
});
