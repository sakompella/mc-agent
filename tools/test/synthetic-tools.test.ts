import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { TOOLS_JSON, toolsJson } from "../src/synthetic-tools.ts";

test("the synthetic pack declares the main loop's tools as they are: rerun bun tools/src/synthetic-tools.ts after a tool changes", () => {
	expect(readFileSync(TOOLS_JSON, "utf8")).toBe(toolsJson());
});
