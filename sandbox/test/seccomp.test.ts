import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Result } from "better-result";
import { BadPin, DENIED_SYSCALLS, fetchPin, hardened, hardenedText, loadUpstream, NAMESPACE_FLAGS, type Profile, type Rule } from "../src/seccomp.ts";

const ORDINARY: readonly string[] = ["read", "write", "openat", "futex", "socket", "personality", "prctl"];

const POOL = [...ORDINARY, ...DENIED_SYSCALLS, "clone", "clone3"];

const allows = (profile: Profile, name: string): boolean => profile.syscalls.some((rule) => rule.action === "SCMP_ACT_ALLOW" && rule.names.includes(name));

const rulesNaming = (profile: Profile, name: string): Rule[] => profile.syscalls.filter((rule) => rule.names.includes(name));

const UNTOUCHED_FIELDS = { defaultErrnoRet: 38, archMap: [{ architecture: "SCMP_ARCH_X86_64" }] };

const drawProfile = (tc: hegel.TestCase): Profile => ({
	defaultAction: "SCMP_ACT_ERRNO",
	...UNTOUCHED_FIELDS,
	syscalls: tc.draw(
		gs.arrays(
			gs.tuples(gs.arrays(gs.sampledFrom(POOL), { minSize: 1, maxSize: 8 }), gs.sampledFrom(["SCMP_ACT_ALLOW", "SCMP_ACT_ERRNO"]), gs.booleans()),
			{ maxSize: 12 },
		),
	).map(([names, action, gated]) => ({ names, action, includes: gated ? { caps: ["CAP_SYS_ADMIN"] } : {} })),
});

describe("hardening any seccomp profile", () => {
	test("allows none of the namespace and mount calls, whatever rules named them", () => {
		hegel.test((tc) => {
			const out = hardened(drawProfile(tc));

			for (const name of DENIED_SYSCALLS) expect(allows(out, name)).toBe(false);
		});
	});

	test("allows clone only with no namespace flag, and refuses clone3 with ENOSYS", () => {
		hegel.test((tc) => {
			const out = hardened(drawProfile(tc));

			expect(rulesNaming(out, "clone")).toEqual([{ names: ["clone"], action: "SCMP_ACT_ALLOW", args: [{ index: 0, value: NAMESPACE_FLAGS, valueTwo: 0, op: "SCMP_CMP_MASKED_EQ" }] }]);
			expect(rulesNaming(out, "clone3")).toEqual([{ names: ["clone3"], action: "SCMP_ACT_ERRNO", errnoRet: 38, errno: "ENOSYS" }]);
		});
	});

	test("leaves every other call as the upstream rules had it, and the rest of the profile as it was", () => {
		hegel.test((tc) => {
			const upstream = drawProfile(tc);
			const out = hardened(upstream);

			for (const name of ORDINARY) expect(rulesNaming(out, name)).toEqual(rulesNaming(upstream, name).map((rule) => ({ ...rule, names: rule.names.filter((n) => ORDINARY.includes(n)) })));
			expect({ ...out, syscalls: [] }).toEqual({ ...upstream, syscalls: [] });
		});
	});

	test("hardening twice gives the same profile as hardening once", () => {
		hegel.test((tc) => {
			const once = hardened(drawProfile(tc));

			expect(hardened(once)).toEqual(once);
		});
	});
});

/** Written out here, not read from the module, so that dropping a call from `DENIED_SYSCALLS` fails a test. */
const EXPECTED_DENIED_SYSCALLS = ["unshare", "setns", "mount", "umount", "umount2", "pivot_root", "fsopen", "fsmount", "fsconfig", "fspick", "move_mount", "open_tree", "mount_setattr"];

const NAMESPACE_FLAG_VALUES = {
	CLONE_NEWTIME: 0x80,
	CLONE_NEWNS: 0x20000,
	CLONE_NEWCGROUP: 0x2000000,
	CLONE_NEWUTS: 0x4000000,
	CLONE_NEWIPC: 0x8000000,
	CLONE_NEWUSER: 0x10000000,
	CLONE_NEWPID: 0x20000000,
	CLONE_NEWNET: 0x40000000,
};

const SIGCHLD = 17;

const THREAD_FLAGS = 0x3d0f00;

/** What the kernel does with a masked-equal rule: the call matches when the argument, masked, equals the rule's second value. */
const cloneIsAllowed = (profile: Profile, flags: number): boolean =>
	rulesNaming(profile, "clone").some((rule) => rule.action === "SCMP_ACT_ALLOW" && (rule.args ?? []).every(({ index, value, valueTwo }) => index === 0 && (flags & value) === valueTwo));

describe("the vendored container-libs profile", () => {
	test("matches the sha256 in its pin", () => {
		expect(loadUpstream().isOk()).toBe(true);
	});

	test("hardens into a default-deny profile that allows no denied call and gives the same bytes every time", () => {
		const upstream = loadUpstream().unwrap();
		const text = hardenedText().unwrap();
		const profile: Profile = JSON.parse(text);

		expect(hardenedText().unwrap()).toBe(text);
		expect(profile.defaultAction).toBe("SCMP_ACT_ERRNO");
		expect(profile).toEqual(hardened(upstream));

		for (const name of DENIED_SYSCALLS) {
			expect(allows(upstream, name)).toBe(true);
			expect(allows(profile, name)).toBe(false);
		}
	});

	test("masks the clone flags that make a namespace: 0x7E020080", () => {
		expect(NAMESPACE_FLAGS).toBe(0x7e020080);
	});

	test("is pinned to a release tag of container-libs, whose commit is a full sha", () => {
		const pin = JSON.parse(readFileSync(new URL("../seccomp/pin.json", import.meta.url), "utf8"));

		expect(pin.repo).toBe("podman-container-tools/container-libs");
		expect(pin.tag).toMatch(/^common\/v\d+\.\d+\.\d+$/);
		expect(pin.path).toBe("common/pkg/seccomp/seccomp.json");
		expect(pin.commit).toMatch(/^[0-9a-f]{40}$/);
	});
});

describe("repinning", () => {
	const SHA = "0123456789abcdef0123456789abcdef01234567";
	const PROFILE = JSON.stringify({ defaultAction: "SCMP_ACT_ERRNO", syscalls: [] });
	const API = "https://api.github.com/repos/podman-container-tools/container-libs";
	const RAW = "https://raw.githubusercontent.com/podman-container-tools/container-libs";

	const served = new Map([
		[`${API}/git/ref/tags/common/v0.67.2`, JSON.stringify({ ref: "refs/tags/common/v0.67.2" })],
		[`${API}/commits/refs/tags/common/v0.67.2`, JSON.stringify({ sha: SHA })],
		[`${RAW}/${SHA}/common/pkg/seccomp/seccomp.json`, PROFILE],
	]);

	const requested: string[] = [];

	const serve = async (url: string): Promise<Result<string, BadPin>> => {
		requested.push(url);
		const body = served.get(url);

		return body === undefined ? Result.err(new BadPin({ message: `GET ${url} answered 404` })) : Result.ok(body);
	};

	test("records the tag, the commit it names and the hash of the file fetched at that commit", async () => {
		requested.length = 0;
		const { pin, text } = (await fetchPin("common/v0.67.2", serve)).unwrap();

		expect(pin).toEqual({
			repo: "podman-container-tools/container-libs",
			tag: "common/v0.67.2",
			commit: SHA,
			path: "common/pkg/seccomp/seccomp.json",
			sha256: createHash("sha256").update(PROFILE).digest("hex"),
		});
		expect(text).toBe(PROFILE);
		expect(requested.at(-1)).toBe(`${RAW}/${SHA}/common/pkg/seccomp/seccomp.json`);
	});

	test("refuses a name that is not a tag, such as a branch, and fetches no file for it", async () => {
		requested.length = 0;

		expect((await fetchPin("main", serve)).isErr()).toBe(true);
		expect(requested.some((url) => url.startsWith(RAW))).toBe(false);
	});
});

describe("every call and flag the profile must refuse, one by one", () => {
	const profile: Profile = JSON.parse(hardenedText().unwrap());

	test("the list of denied calls is exactly the list below", () => {
		expect([...DENIED_SYSCALLS]).toEqual(EXPECTED_DENIED_SYSCALLS);
	});

	test.each(EXPECTED_DENIED_SYSCALLS)("%s is allowed by the upstream profile and by no rule of the generated one", (name) => {
		expect(allows(loadUpstream().unwrap(), name)).toBe(true);
		expect(rulesNaming(profile, name)).toEqual([]);
	});

	test.each(Object.entries(NAMESPACE_FLAG_VALUES))("clone with %s is refused, alone and beside the flags of a thread", (_name, flag) => {
		expect(cloneIsAllowed(profile, flag | SIGCHLD)).toBe(false);
		expect(cloneIsAllowed(profile, flag | THREAD_FLAGS)).toBe(false);
	});

	test("clone without a namespace flag is allowed, for a process and for a thread", () => {
		expect(cloneIsAllowed(profile, SIGCHLD)).toBe(true);
		expect(cloneIsAllowed(profile, THREAD_FLAGS)).toBe(true);
	});
});
