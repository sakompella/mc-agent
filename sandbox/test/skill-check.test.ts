import { describe, expect, test } from "bun:test";
import { checkPodman, pinnedPodman } from "../src/launcher.ts";
import { checkSkill, checkUnavailable } from "../src/skill-check.ts";
import { statePodman } from "./support.ts";
import sandboxImage from "../image.json";

const IMAGE = process.env.LAMO_SANDBOX_BUN_IMAGE ?? `${sandboxImage.name}:${sandboxImage.tag}`;

const skipReason = async (): Promise<string | null> => {
	if (pinnedPodman().isErr()) return "the pinned Podman binary is unavailable; run inside nix develop";

	if ((await checkPodman(process.env)).isErr()) return null;

	return (await statePodman(["image", "exists", IMAGE])).code === 0 ? null : `image ${IMAGE} is not in the launcher's store; build and load it as described in sandbox/README.md`;
};

const skip = await skipReason();

if (skip !== null) console.warn(`SKIPPED skill check container tests: ${skip}`);

const MS = 20_000;

const check = async (source: string) => (await checkSkill(source, MS, IMAGE)).unwrap();

describe.skipIf(skip !== null)(skip === null ? "the library's skill check in the game simulator" : `the library's skill check [SKIPPED: ${skip}]`, () => {
	test("a skill that takes control, chops a log in view and exits by its own choice with 1 is not broken", async () => {
		const checked = await check(`import { mcsdk } from "mcsdk";
await mcsdk.core.takeControl();
const got = await mcsdk.bot.gather("oak_log", { count: 1 });
console.log(got.isOk() ? (await got.value.after).isOk() : got.error.kind);
process.exit(1);
`);

		expect(checked).toMatchObject({ exit: 1, broken: [] });
	}, 60_000);

	test("an error the skill does not handle, game input without control and a loop that does not end are each named", async () => {
		const thrown = await check(`throw new Error("no such slot");\n`);

		expect(thrown.broken).toEqual([expect.stringMatching(/^threw an error it did not handle: Error: no such slot/)]);

		const loop = await check(`import { mcsdk } from "mcsdk";
await mcsdk.core.look({ yaw: 10, pitch: 0 });
for (;;) await mcsdk.core.observe();
`);

		expect(loop.exit).toBeNull();
		expect(loop.broken).toEqual([`did not exit within ${MS / 1000} s`, "was refused look: no-control"]);
	}, 120_000);

	test("the check can run with the checkout's image, and says why it cannot with a missing one", async () => {
		expect(await checkUnavailable(IMAGE)).toBeNull();
		expect(await checkUnavailable("localhost/lamo-no-such-image:1")).toContain("is not in this checkout's launcher store");
	}, 60_000);
});
