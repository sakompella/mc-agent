import { describe, expect, test } from "bun:test";
import { checkPodman, pinnedPodman } from "../src/launcher.ts";
import { checkSkill } from "../src/skill-check.ts";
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

const LIMITS = { ms: 20_000, requests: 500 };

const check = (source: string) => checkSkill(source, LIMITS, IMAGE);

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

	test("an error the skill does not handle, game input without control, too many requests and a loop that does not end are each named", async () => {
		const thrown = await check(`throw new Error("no such slot");\n`);

		expect(thrown.broken).toEqual([expect.stringMatching(/^threw an error it did not handle: Error: no such slot/)]);

		const loop = await check(`import { mcsdk } from "mcsdk";
await mcsdk.core.look({ yaw: 10, pitch: 0 });
for (;;) await mcsdk.core.observe();
`);

		expect(loop.exit).toBeNull();
		expect(loop.broken).toEqual([`did not exit within ${LIMITS.ms / 1000} s`, expect.stringMatching(/^made \d+ requests, over 500$/), "was refused look: no-control"]);
	}, 120_000);
});
