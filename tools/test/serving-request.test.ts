import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SERVING_JSON, servingJson } from "../src/serving-request.ts";

test("the training project's fixture is what the exporter writes and pi-ai sends: rerun bun tools/src/serving-request.ts after either changes", async () => {
	expect(readFileSync(SERVING_JSON, "utf8")).toBe(await servingJson());
});
