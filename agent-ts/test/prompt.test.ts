import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTROLS, PULSE_MS, TURN_DEG } from "../src/controls.ts";
import { buildRequest, SONNET_5_5, SONNET_5_5_FAST, HAIKU_5_5 } from "../src/model.ts";
import { loadPrompts, PROMPTS_DIR, stepText } from "../src/prompt.ts";
import { FIXTURE_PROMPTS } from "./support.ts";

const memory = (n: number) => Array.from({ length: n }, (_, i) => ({ control: "forward", amount: 250, reason: `reason${i}` }));

describe("the step text", () => {
	test("is v0.1's text: the objective, the last steps numbered from 1, and the closing line", () => {
		expect(stepText(FIXTURE_PROMPTS, "walk to the gold block", [])).toBe(
			"Objective: walk to the gold block\nYour last steps, oldest first:\n(none yet)\nChoose the next control.",
		);
		expect(stepText(FIXTURE_PROMPTS, "x", [{ control: "turn_left", amount: 15, reason: "look" }, { control: "stop", amount: null, reason: "wait" }])).toBe(
			"Objective: x\nYour last steps, oldest first:\n1. turn_left 15 - look\n2. stop  - wait\nChoose the next control.",
		);
	});

	test("owner messages follow it", () => {
		expect(stepText(FIXTURE_PROMPTS, "x", [], ["Message from the owner: hi"]).split("\n").at(-1)).toBe("Message from the owner: hi");
	});

	test("a placeholder inside the objective stays as typed", () => {
		expect(stepText(FIXTURE_PROMPTS, "{recent} $& {objective}", [])).toContain("Objective: {recent} $& {objective}\n");
	});
});

describe("the request", () => {
	const request = buildRequest(SONNET_5_5, FIXTURE_PROMPTS, { objective: "o", memory: memory(2), owner: [], image: Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 1) });

	test("has the fields and key order of build_request in v0.1's agent/sonnet.py", () => {
		expect(Object.keys(request)).toEqual(["model", "max_tokens", "system", "thinking", "output_config", "messages"]);
		expect(request).toMatchObject({ model: "claude-sonnet-5-5", max_tokens: 1024, thinking: { type: "adaptive" }, output_config: { effort: "medium" } });
		expect(request.system).toBe(FIXTURE_PROMPTS.system);
	});

	test("is one user turn with the frame first and the text second, and no tools", () => {
		expect(request.messages).toHaveLength(1);
		expect(request.messages[0]!.content.map((b) => b.type)).toEqual(["image", "text"]);
		expect(request.messages[0]!.content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORwE=" } });
		expect(request).not.toHaveProperty("tools");
		expect(request).not.toHaveProperty("stream");
	});

	test("the other model specs only change the thinking fields", () => {
		const low = buildRequest(SONNET_5_5_FAST, FIXTURE_PROMPTS, { objective: "o", memory: [], owner: [], image: new Uint8Array() });
		expect([low.thinking, low.output_config]).toEqual([{ type: "between_tools" }, { effort: "low" }]);
		const haiku = buildRequest(HAIKU_5_5, FIXTURE_PROMPTS, { objective: "o", memory: [], owner: [], image: new Uint8Array() });
		expect(haiku.thinking).toEqual({ type: "disabled" });
		expect(haiku).not.toHaveProperty("output_config");
	});
});

describe("loadPrompts", () => {
	test("v01 in the repo is the text the tests use, so the fixture has not drifted", () => {
		expect(loadPrompts()).toEqual(FIXTURE_PROMPTS);
	});

	test("removes trailing newlines and nothing else, and reads variants by name", () => {
		const dir = mkdtempSync(join(tmpdir(), "prompts-"));
		writeFileSync(join(dir, "system_x.md"), "  S \n\n");
		writeFileSync(join(dir, "step_x.md"), "Goal: {objective}\n{recent}\n");
		const prompts = loadPrompts(dir, "x");
		expect(prompts.system).toBe("  S ");
		expect(stepText(prompts, "o", [])).toBe("Goal: o\n(none yet)");
	});

	test("one pass: a value is not scanned for placeholders, and {notes} is empty-handed", () => {
		const prompts = { system: "", step: "{objective}|{notes}|{other}" };
		expect(stepText(prompts, "{recent}", [])).toBe("{recent}|(none yet)|{other}");
	});
});

describe("the requests v0.1 made before its prompts moved into files", () => {
	type Golden = { name: string; objective: string; image_hex: string; memory: [string, number | null, string][]; request: unknown };
	const golden: Golden[] = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "v01_requests.json"), "utf8"));

	for (const { name, objective, image_hex, memory, request } of golden) {
		test(`${name}: key order and bytes match`, () => {
			const image = Buffer.from(image_hex, "hex");
			const steps = memory.map(([control, amount, reason]) => ({ control, amount, reason }));
			const built = buildRequest(SONNET_5_5, loadPrompts(), { objective, memory: steps, owner: [], image });
			expect(JSON.stringify(built)).toBe(JSON.stringify(request));
		});
	}
});

describe("every variant in prompts/", () => {
	const variants = readdirSync(PROMPTS_DIR)
		.filter((name) => /^system(_.+)?\.md$/.test(name))
		.map((name) => name.replace(/^system_?/, "").replace(/\.md$/, "") || "v01");

	test("there are the three that were compared", () => {
		expect(variants.sort()).toEqual(["general", "general_notes", "v01"]);
	});

	for (const variant of variants) {
		test(`${variant}: the system text names every control and bound the code accepts`, () => {
			const { system } = loadPrompts(PROMPTS_DIR, variant);
			for (const control of CONTROLS) expect(system).toContain(control);
			for (const amount of [...PULSE_MS, ...TURN_DEG]) expect(system).toContain(String(amount));
		});

		test(`${variant}: the step text uses only placeholders that are filled`, () => {
			const prompts = loadPrompts(PROMPTS_DIR, variant);
			expect(prompts.step).toContain("{objective}");
			expect(prompts.step).toContain("{recent}");
			expect(stepText(prompts, "", [])).not.toMatch(/\{(objective|recent|notes)\}/);
		});
	}
});
