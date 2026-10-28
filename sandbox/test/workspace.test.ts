import { describe, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { ContainerExecutionEnv } from "../src/container-env.ts";
import { brokerSocketAt, checkPodman, hostPath, imageRef, unshare, workspaceUnder } from "../src/launcher.ts";
import { simRuntime, statePodman } from "./support.ts";
import { World } from "./sim/world.ts";
import sandboxImage from "../image.json";

const IMAGE = process.env.LAMO_SANDBOX_BUN_IMAGE ?? `${sandboxImage.name}:${sandboxImage.tag}`;

const podman = await checkPodman(process.env);

const available = podman.isOk() && (await statePodman(["image", "exists", IMAGE])).code === 0;

if (!available) console.warn(`SKIPPED workspace container tests: ${podman.isErr() ? podman.error.message : "build and load the runtime image"}`);

/** A container on a fresh run's workspace and broker, against the simulator playing `world`, and a way to run a command in `/work/code` there. */
const codeRun = async (world: World = new World()) => {
	const t = await simRuntime({}, world);
	const { layout } = t.runtime;

	const env = await ContainerExecutionEnv.start({
		workspace: workspaceUnder(t.root, layout.workspace).unwrap(),
		sdk: hostPath(layout.sdk).unwrap(),
		libraries: hostPath(layout.libraries).unwrap(),
		brokerSocket: brokerSocketAt(layout.socket).unwrap(),
		image: imageRef(IMAGE).unwrap(),
	});

	const run = async (command: string) => {
		let output = "";
		const ran = getOrThrow(await env.exec(command, { cwd: "/work/code", onOutput: (chunk) => void (output += chunk) }, BACKGROUND_CONTEXT));

		return { code: ran.exitCode, output };
	};

	const close = async () => {
		await env.cleanup(BACKGROUND_CONTEXT);
		await t.runtime.stop();
		(await unshare(["rm", "-rf", layout.workspace])).unwrap();
		t.remove();
	};

	return { runtime: t.runtime, run, close };
};

describe.skipIf(!available)("the example programs in /work/code, in a sandbox container on the run's broker", () => {
	test("pass tsrs under their own package settings and main.ts runs with bun, while tsrs refuses a type error beside them", async () => {
		const { run, close } = await codeRun();

		try {
			expect(await run("tsrs --noEmit && bun run main.ts")).toEqual({ code: 0, output: expect.stringMatching(/^logged as span \S+\n$/) });

			const wrong = await run(`printf 'const turns: number = "four";\\n' > wrong.ts && tsrs --noEmit`);

			expect(wrong.code).not.toBe(0);
			expect(wrong.output).toContain("wrong.ts");
		} finally {
			await close();
		}
	}, 120_000);

	test("status.ts prints the HUD and inventory.ts the stacks of the inventory it opened and closed", async () => {
		const world = new World();

		world.wood = 2;
		const { run, close } = await codeRun(world);

		try {
			expect(await run("bun run status.ts")).toEqual({ code: 0, output: expect.stringContaining('"hud":{"health":20') });
			expect(await run("bun run inventory.ts")).toEqual({ code: 0, output: expect.stringMatching(/^hotbar 0: 2 .*Log$/m) });
			expect(world.taps).toEqual(["inventory", "close_screen"]);
		} finally {
			await close();
		}
	}, 120_000);

	test("walk-until.ts stops walking at a drop in health, and watch-damage.ts notes the next drop", async () => {
		const world = new World();
		const { runtime, run, close } = await codeRun(world);
		const hurt = (health: number) => setTimeout(() => void (world.health = health), 2000);

		try {
			hurt(14);
			expect(await run("bun run walk-until.ts 20")).toEqual({ code: 0, output: expect.stringMatching(/^damage 20 -> 14; moved \{/m) });
			hurt(8);
			const watched = await run("timeout 5 bun run watch-damage.ts");
			const { events } = await runtime.events.read(0, 0);

			expect(watched.output).toMatch(/^watching for damage\nhealth 14 -> 8 at \d{2}:\d{2}:\d{2} UTC\n/);
			expect(events).toContainEqual(expect.objectContaining({ kind: "note", program: "/work/code/watch-damage.ts", text: expect.stringMatching(/^health 14 -> 8 at /) }));
		} finally {
			await close();
		}
	}, 120_000);

	test("hold-until.ts ends a hold at a drop in health or air and at its time limit, and alert.ts notes each event of the kinds it names and no other", async () => {
		const world = new World();
		const { runtime, run, close } = await codeRun(world);
		const later = (change: () => void) => setTimeout(change, 2000);

		try {
			expect((await run("tsrs --noEmit")).code).toBe(0);

			later(() => void (world.health = 14));
			expect(await run("bun run hold-until.ts attack 10000")).toEqual({ code: 0, output: expect.stringMatching(/^damage 20 -> 14; moved \{/m) });

			later(() => void (world.air = 7));
			expect(await run("bun run hold-until.ts move forward 20000")).toEqual({ code: 0, output: expect.stringMatching(/^air 7; moved \{/m) });

			expect(await run("bun run hold-until.ts use 1500")).toEqual({ code: 0, output: expect.stringMatching(/^time; moved \{/m) });

			later(() => {
				world.screen = "inventory";
				world.health = 8;
			});
			const watched = await run("timeout 6 bun run alert.ts damage death");
			const notes = (await runtime.events.read(0, 0)).events.filter((event) => event.kind === "note" && event.program === "/work/code/alert.ts");

			expect(watched.output).toMatch(/^alerting on damage, death\ndamage: health 14 -> 8 at \d{2}:\d{2}:\d{2} UTC\n$/);
			expect(notes).toEqual([expect.objectContaining({ text: expect.stringMatching(/^damage: health 14 -> 8 at /) })]);
		} finally {
			await close();
		}
	}, 120_000);
});
