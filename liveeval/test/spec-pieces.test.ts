import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result, type Schema } from "effect";
import { encodeSpec, loadSpec, specOf } from "../src/run-spec.ts";

const dir = mkdtempSync(join(tmpdir(), "spec-pieces-"));

const write = (name: string, value: Schema.JsonObject): string => {
	mkdirSync(join(dir, name, ".."), { recursive: true });
	writeFileSync(join(dir, name), JSON.stringify(value));

	return join(dir, name);
};

test("a spec is its pieces merged in order under its own keys, and loads as the spec written out whole", () => {
	write("pieces/opus.json", {
		agent: { ai_config: { aliases: { main: { route: "anthropic", model: "claude-opus-5-5", effort: "high" } } }, seed_knowledge: "knowledge" },
		team: { players: [{ set: "lamo_b", agent: { wiki: "wiki" } }] },
	});
	write("pieces/terra.json", { agent: { ai_config: { aliases: { main: { route: "openai", model: "gpt-6.1-terra" } } } } });
	write("pieces/t13.json", { play: { kind: "bench", task: "T13", seed: 1, template: "t13-w1" }, seconds: 600 });

	const merged = loadSpec(
		write("specs/run.json", {
			extends: ["../pieces/opus.json", "../pieces/terra.json", "../pieces/t13.json"],
			play: { kind: "free", objective: "Make a crafting table." },
			agent: { ai_config: { aliases: { main: { effort: null } }, spendUsd: 2 }, spend_cap_usd: 3 },
		}),
	);

	const whole = specOf(
		{
			play: { kind: "free", objective: "Make a crafting table." },
			seconds: 600,
			agent: { ai_config: { aliases: { main: { route: "openai", model: "gpt-6.1-terra" } }, spendUsd: 2 }, seed_knowledge: join(dir, "pieces/knowledge"), spend_cap_usd: 3 },
			team: { players: [{ set: "lamo_b", agent: { wiki: join(dir, "pieces/wiki") } }] },
		},
		join(dir, "specs/run.json"),
	);

	expect(encodeSpec(Result.getOrThrow(merged))).toEqual(encodeSpec(Result.getOrThrow(whole)));
});

test("a spec that extends itself, by way of another, is refused", () => {
	write("a.json", { extends: "b.json", play: { kind: "reach", seed: 1 } });
	write("b.json", { extends: "a.json" });

	expect(Result.isFailure(loadSpec(join(dir, "a.json")))).toBe(true);
});
