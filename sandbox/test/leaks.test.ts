import { describe, expect, test } from "bun:test";
import { checkPodman } from "../src/launcher.ts";
import { runIn, SANDBOX_DIR, statePodman } from "./support.ts";
import sandboxImage from "../image.json";

const available = (await checkPodman(process.env)).isOk() && (await statePodman(["image", "exists", `${sandboxImage.name}:${sandboxImage.tag}`])).code === 0;

const containers = async (): Promise<string[]> => (await statePodman(["ps", "--all", "--format", "{{.Names}}"])).stdout.split("\n").filter((name) => name !== "");

const leakingSuite = (mode: "fail" | "hang") => Bun.spawn(["bun", "test", "./test/fixtures/leaking-test.ts"], { cwd: SANDBOX_DIR, env: { ...process.env, LEAK_MODE: mode }, stdout: "pipe", stderr: "pipe" });

describe.skipIf(!available)("the suite's containers", () => {
	test("a test that fails after starting a container leaves none", async () => {
		const ran = await runIn(["bun", "test", "./test/fixtures/leaking-test.ts"], { ...process.env, LEAK_MODE: "fail" });

		expect(ran.code).not.toBe(0);
		expect(await containers()).toEqual([]);
	}, 120_000);

	test("a container no suite labelled, as a live run's, survives a suite's sweeps", async () => {
		const ran = await runIn(["bun", "test", "./test/fixtures/leaking-test.ts"], { ...process.env, LEAK_MODE: "bystander" });
		const left = await containers();

		await statePodman(["rm", "--all", "--force", "--time", "0"]);
		expect(ran.code).toBe(0);
		expect(left).toHaveLength(1);
	}, 120_000);

	test("a suite stopped with SIGTERM leaves none", async () => {
		const suite = leakingSuite("hang");
		const reader = suite.stdout.getReader();
		let seen = "";

		while (!seen.includes("LAUNCHED")) {
			const chunk = await reader.read();

			if (chunk.done) break;
			seen += new TextDecoder().decode(chunk.value);
		}

		expect(seen).toContain("LAUNCHED");
		expect(await containers()).not.toEqual([]);
		suite.kill("SIGTERM");
		await suite.exited;
		expect(await containers()).toEqual([]);
	}, 120_000);
});
