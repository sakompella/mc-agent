import { expect, test } from "bun:test";
import { parseReads } from "../src/helper-reads.ts";
import { runIn } from "./support.ts";

test("helper selection is exact, optional and rejects invalid names", () => {
	expect(parseReads(undefined).unwrap()).toEqual([]);
	expect(parseReads("entities,crosshair,heightGrid").unwrap()).toEqual(["entities", "crosshair", "heightGrid"]);
	expect(parseReads("entities,entities").unwrap()).toEqual(["entities"]);

	for (const text of ["", "entities,", "entities,position", "heightgrid", "crosshair, entities"]) expect(parseReads(text).isErr()).toBe(true);
});

test("agent rejects unknown helper names before reading credentials or opening a runtime", async () => {
	const ran = await runIn([process.execPath, "src/cli.ts", "agent", "--reads", "entities,position", "--token-file", "/no-credentials", "look"]);

	expect(ran.code).toBe(1);
	expect(ran.stderr).toContain("--reads takes comma-separated names");
	expect(ran.stderr).not.toContain("bridge token");
});
