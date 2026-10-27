import { describe, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { ContainerExecutionEnv } from "../src/container-env.ts";
import { brokerSocketAt, checkPodman, hostPath, imageRef, unshare, workspaceUnder } from "../src/launcher.ts";
import { simRuntime, statePodman } from "./support.ts";
import sandboxImage from "../image.json";

const IMAGE = process.env.LAMO_SANDBOX_BUN_IMAGE ?? `${sandboxImage.name}:${sandboxImage.tag}`;

const podman = await checkPodman(process.env);

const available = podman.isOk() && (await statePodman(["image", "exists", IMAGE])).code === 0;

if (!available) console.warn(`SKIPPED workspace container tests: ${podman.isErr() ? podman.error.message : "build and load the runtime image"}`);

describe.skipIf(!available)("the example program in /work/code, in a sandbox container on the run's broker", () => {
	test("passes tsrs under its own package settings and runs with bun, while tsrs refuses a type error beside it", async () => {
		const t = await simRuntime();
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

		try {
			expect(await run("tsrs --noEmit && bun run main.ts")).toEqual({ code: 0, output: expect.stringMatching(/^logged as span \S+\n$/) });

			const wrong = await run(`printf 'const turns: number = "four";\\n' > wrong.ts && tsrs --noEmit`);

			expect(wrong.code).not.toBe(0);
			expect(wrong.output).toContain("wrong.ts");
		} finally {
			await env.cleanup(BACKGROUND_CONTEXT);
			await t.runtime.stop();
			(await unshare(["rm", "-rf", layout.workspace])).unwrap();
			t.remove();
		}
	}, 120_000);
});
