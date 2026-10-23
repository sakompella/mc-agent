import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Result, TaggedError } from "better-result";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

const Argument = Type.Object({ index: Type.Integer(), value: Type.Number(), valueTwo: Type.Number(), op: Type.String() }, { additionalProperties: true });

const Rule = Type.Object(
	{
		names: Type.Array(Type.String()),
		action: Type.String(),
		args: Type.Optional(Type.Union([Type.Array(Argument), Type.Null()])),
		errnoRet: Type.Optional(Type.Integer()),
		errno: Type.Optional(Type.String()),
	},
	{ additionalProperties: true },
);

const Profile = Type.Object({ defaultAction: Type.String(), syscalls: Type.Array(Rule) }, { additionalProperties: true });

/** A containers/common seccomp profile. Fields this module does not touch pass through unchanged. */
export type Profile = Static<typeof Profile>;

export type Rule = Static<typeof Rule>;

const Pin = Type.Object(
	{
		repo: Type.String(),
		tag: Type.String(),
		commit: Type.String({ pattern: "^[0-9a-f]{40}$" }),
		path: Type.String(),
		sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
	},
	{ additionalProperties: false },
);

/** Where the vendored profile came from: a release tag, the commit the tag pointed at, and the file's hash. */
export type Pin = Static<typeof Pin>;

export class BadPin extends TaggedError("BadPin")<{ message: string }> {}

const SECCOMP_DIR = fileURLToPath(new URL("../seccomp/", import.meta.url));

const PIN_FILE = `${SECCOMP_DIR}pin.json`;

const UPSTREAM_FILE = `${SECCOMP_DIR}upstream.json`;

/** The namespace-creating and mount calls. With no capabilities the profile's cap-gated rules never apply, so removal leaves them to the default action, ENOSYS. */
export const DENIED_SYSCALLS: readonly string[] = [
	"unshare",
	"setns",
	"mount",
	"umount",
	"umount2",
	"pivot_root",
	"fsopen",
	"fsmount",
	"fsconfig",
	"fspick",
	"move_mount",
	"open_tree",
	"mount_setattr",
];

const CLONE_NEWTIME = 0x80;

const CLONE_NEWNS = 0x20000;

const CLONE_NEWCGROUP = 0x2000000;

const CLONE_NEWUTS = 0x4000000;

const CLONE_NEWIPC = 0x8000000;

const CLONE_NEWUSER = 0x10000000;

const CLONE_NEWPID = 0x20000000;

const CLONE_NEWNET = 0x40000000;

/** Every `clone` flag that makes a new namespace: 0x7E020080. */
export const NAMESPACE_FLAGS = CLONE_NEWTIME | CLONE_NEWNS | CLONE_NEWCGROUP | CLONE_NEWUTS | CLONE_NEWIPC | CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWNET;

const ENOSYS = 38;

const CLONE_WITHOUT_NAMESPACES: Rule = {
	names: ["clone"],
	action: "SCMP_ACT_ALLOW",
	args: [{ index: 0, value: NAMESPACE_FLAGS, valueTwo: 0, op: "SCMP_CMP_MASKED_EQ" }],
};

/** `clone3` takes its flags from user memory, which seccomp cannot read, so it is refused and libc falls back to `clone`. */
const CLONE3_ENOSYS: Rule = { names: ["clone3"], action: "SCMP_ACT_ERRNO", errnoRet: ENOSYS, errno: "ENOSYS" };

const REPLACED_SYSCALLS: ReadonlySet<string> = new Set([...DENIED_SYSCALLS, "clone", "clone3"]);

const withoutReplaced = (rule: Rule): Rule[] => {
	const names = rule.names.filter((name) => !REPLACED_SYSCALLS.has(name));

	return names.length > 0 ? [{ ...rule, names }] : [];
};

/** The upstream profile with the denied calls removed, `clone` limited to flags that make no namespace, and `clone3` refused with ENOSYS. */
export const hardened = (upstream: Profile): Profile => ({
	...upstream,
	syscalls: [...upstream.syscalls.flatMap(withoutReplaced), CLONE_WITHOUT_NAMESPACES, CLONE3_ENOSYS],
});

export const render = (profile: Profile): string => `${JSON.stringify(profile, null, "\t")}\n`;

const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

const parseAs = <S extends TSchema>(schema: S, text: string, what: string): Result<Static<S>, BadPin> => {
	const raw = Result.try(() => JSON.parse(text));

	return raw.isOk() && Value.Check(schema, raw.value) ? Result.ok(raw.value) : Result.err(new BadPin({ message: `${what} is not the expected JSON` }));
};

/** The vendored upstream profile, read only if its hash is the pinned one. */
export const loadUpstream = (): Result<Profile, BadPin> => {
	const pin = parseAs(Pin, readFileSync(PIN_FILE, "utf8"), "seccomp/pin.json");

	if (pin.isErr()) return Result.err(pin.error);
	const text = readFileSync(UPSTREAM_FILE, "utf8");
	const actual = sha256Of(text);

	if (actual !== pin.value.sha256) return Result.err(new BadPin({ message: `seccomp/upstream.json has sha256 ${actual}, the pin says ${pin.value.sha256}` }));

	return parseAs(Profile, text, "seccomp/upstream.json");
};

/** The profile podman is given, as the exact bytes `render` makes of it. */
export const hardenedText = (): Result<string, BadPin> => loadUpstream().map((upstream) => render(hardened(upstream)));

/** The repository that holds the profile: containers/common moved to containers/container-libs (`go.podman.io/common`), which GitHub now serves as podman-container-tools/container-libs. */
const GITHUB_REPO = "podman-container-tools/container-libs";

const PROFILE_PATH = "common/pkg/seccomp/seccomp.json";

const Commit = Type.Object({ sha: Pin.properties.commit }, { additionalProperties: true });

/** Fetches a URL as text. It is a parameter of `fetchPin` so a test can answer without the network. */
export type Get = (url: string) => Promise<Result<string, BadPin>>;

const get: Get = async (url) => {
	const response = await fetch(url);

	return response.ok ? Result.ok(await response.text()) : Result.err(new BadPin({ message: `GET ${url} answered ${response.status}` }));
};

/** The pin for a release tag and the file it pins. The file is fetched by the commit the tag names, so a moved or reused name cannot change it, and a name that is not a tag is refused. */
export const fetchPin = async (tag: string, fetchText: Get = get): Promise<Result<{ pin: Pin; text: string }, BadPin>> => {
	const tagPath = tag.split("/").map(encodeURIComponent).join("/");
	const api = `https://api.github.com/repos/${GITHUB_REPO}`;
	const exists = await fetchText(`${api}/git/ref/tags/${tagPath}`);

	if (exists.isErr()) return Result.err(new BadPin({ message: `${tag} is not a tag of ${GITHUB_REPO}: ${exists.error.message}` }));
	const commit = (await fetchText(`${api}/commits/refs/tags/${tagPath}`)).andThen((body) => parseAs(Commit, body, `the commit of ${tag}`));

	if (commit.isErr()) return Result.err(commit.error);

	const text = (await fetchText(`https://raw.githubusercontent.com/${GITHUB_REPO}/${commit.value.sha}/${PROFILE_PATH}`)).andThen((body) =>
		parseAs(Profile, body, `${PROFILE_PATH} at ${tag}`).map(() => body),
	);

	return text.map((body) => ({ pin: { repo: GITHUB_REPO, tag, commit: commit.value.sha, path: PROFILE_PATH, sha256: sha256Of(body) }, text: body }));
};

/** Repin to a container-libs release tag: vendor the profile at the commit the tag names and write the pin. */
export const pinTag = async (tag: string): Promise<Result<Pin, BadPin>> => {
	const fetched = await fetchPin(tag);

	if (fetched.isErr()) return Result.err(fetched.error);
	writeFileSync(UPSTREAM_FILE, fetched.value.text);
	writeFileSync(PIN_FILE, `${JSON.stringify(fetched.value.pin, null, "\t")}\n`);

	return Result.ok(fetched.value.pin);
};
