import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { DENIED_SYSCALLS, hardened, hardenedText, loadUpstream, NAMESPACE_FLAGS, type Profile, type Rule } from "../src/seccomp.ts";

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

describe("the vendored containers/common profile", () => {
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
});
