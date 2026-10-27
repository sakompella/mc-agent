import { describe, expect, test } from "bun:test";
import { checkPodman } from "../src/launcher.ts";
import { SANDBOX_DIR, statePodman } from "./support.ts";
import sandboxImage from "../image.json";

const available = (await checkPodman(process.env)).isOk() && (await statePodman(["image", "exists", `${sandboxImage.name}:${sandboxImage.tag}`])).code === 0;

const containers = async (): Promise<string[]> => (await statePodman(["ps", "--all", "--format", "{{.Names}}"])).stdout.split("\n").filter((name) => name !== "");

const leakingSuite = (mode: "fail" | "hang" | "bystander") =>
	Bun.spawn(["bun", "test", "./test/fixtures/leaking-test.ts"], { cwd: SANDBOX_DIR, env: { ...process.env, LEAK_MODE: mode }, stdout: "pipe", stderr: "pipe" });

describe.skipIf(!available)("the suite's containers", () => {
	test("a test that fails after starting a container leaves none", async () => {
		const before = await containers();
		const suite = leakingSuite("fail");

		expect(await suite.exited).not.toBe(0);
		expect(await containers()).toEqual(before);
	}, 120_000);

	test("a container no suite labelled, as a live run's, survives a suite's sweeps", async () => {
		const before = await containers();

		expect(await leakingSuite("bystander").exited).toBe(0);
		const left = (await containers()).filter((name) => !before.includes(name));

		await statePodman(["rm", "--force", "--time", "0", ...left]);
		expect(left).toHaveLength(1);
	}, 120_000);

	test("a suite stopped with SIGTERM leaves none", async () => {
		const before = await containers();
		const suite = leakingSuite("hang");
		const reader = suite.stdout.getReader();
		let seen = "";

		while (!seen.includes("LAUNCHED")) {
			const chunk = await reader.read();

			if (chunk.done) break;
			seen += new TextDecoder().decode(chunk.value);
		}

		expect(seen).toContain("LAUNCHED");
		const during = await containers();

		suite.kill("SIGTERM");
		await suite.exited;
		expect(during.length).toBeGreaterThan(before.length);
		expect(await containers()).toEqual(before);
	}, 120_000);
});
