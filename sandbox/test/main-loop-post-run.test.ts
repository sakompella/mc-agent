import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { RUN_OVER } from "../src/main-loop/prompts.ts";
import { MCSDK_DIR, readTrace, type SimRuntime, simRuntime, testerSays } from "./support.ts";
import { ABOUT, MODEL, WALK, open, scriptedModel, until } from "./main-loop-support.ts";

describe("the post-run turn", () => {
	const TRY = `import { mcsdk } from "mcsdk";

const taken = await mcsdk.core.takeControl();
const moved = await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 300 });

console.log(\`take \${taken.isOk() ? "held" : taken.error.kind}, move \${moved.isOk() ? "applied" : moved.error.kind}\`);
`;

	const PAPERCUT = `${process.execPath} ${join(MCSDK_DIR, "commands", "papercut.ts")} "walk ends early" --expected "a walk" --happened "a stop"`;

	const LIMITS = { ms: 60_000, outputTokens: 1_000_000 };

	/** A model that never ends its turn: every reply runs one more bash command. */
	const endlessModel = () => {
		const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });

		const respond = (): AssistantMessage => {
			faux.appendResponses([respond]);

			return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.05" })], { stopReason: "toolUse" });
		};

		faux.setResponses([respond]);
		const models = createModels();

		models.setProvider(faux.provider);

		return { models, heard: [], results: [], listed: new Set<string>(), answers: () => 0 };
	};

	const phases = (t: SimRuntime) => readTrace(t.runtime.layout.trace).filter((line) => line.kind === "phase");

	test("hears the end of the run once, after game input closed and the walk in progress let go of its keys: its code is refused control, its papercut is stamped post-run, and its turns hang under one post-run span", async () => {
		const t = await simRuntime({ about: ABOUT });

		t.write("walk.ts", WALK.replace("1500", "8000"));
		t.write("try.ts", TRY);

		const model = scriptedModel((heard) => {
			if (heard === "Chat from tester: walk") return [fauxToolCall("bash", { command: `${process.execPath} run walk.ts`, async: true })];

			if (heard === RUN_OVER) return [fauxToolCall("bash", { command: `${process.execPath} run try.ts` }), fauxToolCall("bash", { command: PAPERCUT })];

			return [];
		});

		const loop = await open(t, model);

		try {
			await loop.deliver(testerSays("walk"));
			await until(() => t.sim.heldKeys.includes("forward"));
			await loop.postRun(LIMITS, new AbortController().signal);

			expect(t.sim.heldKeys).toEqual([]);
			expect(model.heard.filter((heard) => heard === RUN_OVER)).toHaveLength(1);
			expect(model.results.filter((result) => result.tool === "bash").map((result) => result.text)).toEqual([
				expect.stringContaining("running, id 1"),
				expect.stringContaining("take NoControl, move NoControl"),
				expect.stringContaining("recorded"),
			]);
			expect(
				readFileSync(t.runtime.layout.papercuts, "utf8")
					.split("\n")
					.filter((line) => line !== "")
					.map((line) => JSON.parse(line).stamp.phase),
			).toEqual(["post-run"]);
			const [phase, ...more] = phases(t);

			expect(more).toEqual([]);
			expect(phase).toMatchObject({ name: "post-run", parent: null, attrs: { ended: "turn-ended", limits: LIMITS } });
			const turns = readTrace(t.runtime.layout.trace).filter((line) => line.kind === "turn" && line.start >= (phase?.start ?? ""));

			expect(turns.length).toBeGreaterThan(0);
			expect(turns.every((line) => line.parent === phase?.span)).toBe(true);
		} finally {
			await loop.stop();
			await t.stop();
		}
	}, 60_000);

	test("with game input closed, the turn can still write: a program it leaves in /work/skills and a lesson in /work/notes stay in the workspace for the harvest", async () => {
		const t = await simRuntime({ about: ABOUT });
		const skill = "// Chops the log in front. Run: bun run /work/skills/chop.ts. Prints the logs held.\nconsole.log(0);\n";
		const note = "Drowned at 4:10 walking into a lake. Check the ground ahead for water before each step.\n";

		const model = scriptedModel((heard) =>
			heard === RUN_OVER ? [fauxToolCall("bash", { command: `echo ${btoa(skill)} | base64 -d > skills/chop.ts && echo ${btoa(note)} | base64 -d > notes/drowning.md` })] : [],
		);

		const loop = await open(t, model);

		try {
			await loop.postRun(LIMITS, new AbortController().signal);

			expect(readFileSync(join(t.runtime.layout.workspace, "skills", "chop.ts"), "utf8")).toBe(skill);
			expect(readFileSync(join(t.runtime.layout.workspace, "notes", "drowning.md"), "utf8")).toBe(note);
		} finally {
			await loop.stop();
			await t.stop();
		}
	}, 60_000);

	test("property: a conversation that never ends its turn is cut at the time limit or at the output token cap, whichever comes first, or when the run is stopped", async () => {
		await hegel.testAsync(
			async (tc) => {
				const bound = tc.draw(gs.sampledFrom(["time", "tokens", "stopped"] as const));
				const t = await simRuntime({ about: ABOUT });
				const loop = await open(t, endlessModel());
				const stopping = new AbortController();
				const limits = { ms: bound === "time" ? 300 : 60_000, outputTokens: bound === "tokens" ? 1 : 1_000_000 };

				try {
					const started = performance.now();
					const postRun = loop.postRun(limits, stopping.signal);

					if (bound === "stopped") setTimeout(() => stopping.abort(), 300);
					await postRun;

					expect(performance.now() - started).toBeLessThan(10_000);
					expect(phases(t)).toEqual([expect.objectContaining({ name: "post-run", attrs: expect.objectContaining({ ended: bound }) })]);
				} finally {
					await loop.stop();
					await t.stop();
				}
			},
			{ testCases: 6 },
		);
	}, 120_000);
});
