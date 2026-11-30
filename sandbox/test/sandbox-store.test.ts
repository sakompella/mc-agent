import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Result } from "better-result";
import { containerSkip, runIn, statePodman } from "./support.ts";
import { pinnedPodman, brokerSocketAt, checkPodman, hostPath, imageRef, launch, loadImage, stateDirAt, workspaceUnder } from "../src/launcher.ts";
import { HOST_UID, hostEnv, type HostIds, IMAGE, plantPauseProcess, statePodmanOk, unshare } from "./sandbox-support.ts";

const skip = await containerSkip("sandbox container tests", IMAGE);

describe.skipIf(skip !== null)("a pause process planted in the launcher's own state", () => {
	const states: string[] = [];
	const planted: Bun.Subprocess[] = [];

	/** A launcher state whose runtime directory names a planted pause process. */
	const plantedState = async (onHost: HostIds): Promise<string> => {
		const state = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-state-"));

		chmodSync(state, 0o700);
		states.push(state);
		planted.push(await plantPauseProcess(join(state, "run"), onHost));

		return state;
	};

	afterAll(async () => {
		for (const holder of planted) holder.kill();

		for (const state of states) await unshare("rm", "-rf", state);
	});

	test("makes the launcher refuse, because uid 1000 would be the host user", async () => {
		const refused = await checkPodman(hostEnv(), await plantedState({ uid: true, gid: true }));

		expect(refused.isErr() && refused.error.message).toContain(`container uid 1000 maps to host uid ${HOST_UID}`);
	});

	test("makes the launcher refuse when only gid 1000 would be the host user's group", async () => {
		const refused = await checkPodman(hostEnv(), await plantedState({ uid: false, gid: true }));

		expect(refused.isErr() && refused.error.message).toContain(`container gid 1000 maps to host gid ${userInfo().gid}`);
	});
});

describe.skipIf(skip !== null)("a launcher state directory of another user", () => {
	let scratch = "";

	beforeAll(async () => {
		scratch = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-foreign-"));
		mkdirSync(join(scratch, "state"), { mode: 0o700 });
		chmodSync(join(scratch, "state"), 0o700);
		await unshare("chown", "1:1", join(scratch, "state"));
	});

	afterAll(() => unshare("rm", "-rf", scratch));

	test("is refused because it is not this user's, even closed to everyone else", () => {
		const refused = stateDirAt(join(scratch, "state"));

		expect(statSync(join(scratch, "state")).uid).not.toBe(HOST_UID);
		expect(refused.isErr() && refused.error.message).toContain("must be a directory of this user");
	});
});

/** A new launcher state directory, which gets a store and a pause process of its own on first use. */
const freshState = (): string => {
	const state = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-state-"));

	chmodSync(state, 0o700);

	return state;
};

/** Stop the pause process podman started for `state`, if it is still there, and remove the state with the subordinate-owned files in its store. */
const removeState = async (state: string): Promise<void> => {
	const pauseFile = join(state, "run", "libpod", "tmp", "pause.pid");

	if (existsSync(pauseFile)) Result.try(() => process.kill(Number(readFileSync(pauseFile, "utf8"))));
	await unshare("rm", "-rf", state);
};

describe.skipIf(skip !== null)("loading an image", () => {
	let state = "";
	let tarball = "";

	beforeAll(async () => {
		state = freshState();
		tarball = join(state, "image.tar");
		await statePodmanOk(["save", "--output", tarball, IMAGE]);
	}, 120_000);

	afterAll(() => removeState(state));

	test("puts the images of a tarball from podman save into the store the launcher runs images from", async () => {
		const loaded = await loadImage(tarball, hostEnv(), state);

		expect(loaded.isErr() ? loaded.error.message : null).toBeNull();
		expect((await statePodman(["image", "exists", IMAGE], state)).code).toBe(0);
	}, 120_000);
});

describe.skipIf(skip !== null)("a store directory that group and others can write", () => {
	const states: string[] = [];

	afterAll(async () => {
		for (const state of states) await removeState(state);
	});

	for (const [role, dir] of [
		["graphroot", "storage"],
		["runroot", join("run", "containers")],
	] as const) {
		test(`as the ${role} makes the launcher refuse`, async () => {
			const state = freshState();

			states.push(state);
			(await checkPodman(hostEnv(), state)).unwrap();
			chmodSync(join(state, dir), 0o777);
			const refused = await checkPodman(hostEnv(), state);

			expect(refused.isErr() && refused.error.message).toContain(`store directory ${join(state, dir)}`);
		}, 60_000);
	}
});

type ScratchPodman = { readonly graphRoot: string; readonly runRoot: string; readonly database: string; readonly runtimeDir?: string };

/** Plain podman, with the store and database given and none of the launcher's checks, run in `dir`, where its config files go. */
const scratchPodman = async (dir: string, { graphRoot, runRoot, database, runtimeDir }: ScratchPodman, ...args: string[]): Promise<string> => {
	writeFileSync(join(dir, "storage.conf"), `[storage]\ndriver = "overlay"\ngraphroot = ${JSON.stringify(graphRoot)}\nrunroot = ${JSON.stringify(runRoot)}\n`);
	writeFileSync(join(dir, "containers.conf"), `[engine]\nstatic_dir = ${JSON.stringify(database)}\n`);
	const runtime = runtimeDir === undefined ? {} : { XDG_RUNTIME_DIR: runtimeDir };
	const ran = await runIn([pinnedPodman().unwrap(), ...args], { ...hostEnv(), ...runtime, CONTAINERS_CONF: join(dir, "containers.conf"), CONTAINERS_STORAGE_CONF: join(dir, "storage.conf") });

	if (ran.code !== 0) throw new Error(`podman ${args.join(" ")} exited ${ran.code}: ${ran.stderr}`);

	return ran.stdout.trim();
};

describe.skipIf(skip !== null)("an image store the launcher does not own", () => {
	const CRAFTED_IMAGE = "localhost/sandbox-test-crafted:1";
	const SECRET = "a host file behind a 0700 parent\n";
	let scratch = "";
	let dataHome = "";
	let graphRoot = "";
	let socket: Bun.UnixSocketListener<undefined>;
	const states: string[] = [];

	/**
	 * A store at `XDG_DATA_HOME` in `scratch`, as a caller could name it, holding an image whose top layer is a symlink to a host directory.
	 * The directory, readable by others, sits in a 0700 one, so only the host user could read it, unless podman mounts it.
	 */
	beforeAll(async () => {
		scratch = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-store-"));
		dataHome = join(scratch, "data");
		graphRoot = join(dataHome, "containers", "storage");
		const victim = join(scratch, "home", "victim");
		const context = join(scratch, "context");
		const crafting = { graphRoot, runRoot: join(scratch, "runroot"), database: join(scratch, "libpod") };

		mkdirSync(victim, { recursive: true });
		chmodSync(dirname(victim), 0o700);
		chmodSync(victim, 0o755);
		writeFileSync(join(victim, "secret.txt"), SECRET);
		chmodSync(join(victim, "secret.txt"), 0o644);
		mkdirSync(context);
		writeFileSync(join(context, "marker"), "marker\n");
		writeFileSync(join(context, "Containerfile"), `FROM ${IMAGE}\nCOPY marker /marker\n`);
		await statePodmanOk(["save", "--output", join(scratch, "image.tar"), IMAGE]);
		await scratchPodman(scratch, crafting, "load", "--quiet", "--input", join(scratch, "image.tar"));
		await scratchPodman(scratch, crafting, "build", "--quiet", "--pull=never", "--network=none", "--tag", CRAFTED_IMAGE, context);
		const topLayer = await scratchPodman(scratch, crafting, "image", "inspect", "--format", "{{.GraphDriver.Data.UpperDir}}", CRAFTED_IMAGE);

		await unshare("rm", "-rf", topLayer);
		symlinkSync(victim, topLayer);
		mkdirSync(join(scratch, "runs", "workspace"), { recursive: true });
		mkdirSync(join(scratch, "empty"));
		socket = Bun.listen({ unix: join(scratch, "broker.sock"), socket: { data: () => undefined } });
	}, 240_000);

	afterAll(async () => {
		socket?.stop(true);

		for (const state of states) await removeState(state);
		await unshare("rm", "-rf", scratch);
	});

	const newState = (): string => {
		const state = freshState();

		states.push(state);

		return state;
	};

	test("named by the caller's XDG_DATA_HOME, is not used: its image is not found, and the host file stays unread", async () => {
		const spec = {
			workspace: workspaceUnder(join(scratch, "runs"), join(scratch, "runs", "workspace")).unwrap(),
			sdk: hostPath(join(scratch, "empty")).unwrap(),
			libraries: hostPath(join(scratch, "empty")).unwrap(),
			brokerSocket: brokerSocketAt(join(scratch, "broker.sock")).unwrap(),
			interactive: false,
			image: imageRef(CRAFTED_IMAGE).unwrap(),
			command: ["cat", "/secret.txt"],
		};

		const result = await launch(spec, "pipe", { ...hostEnv(), XDG_DATA_HOME: dataHome }, newState());

		expect(result.isErr()).toBe(true);

		if (result.isErr()) {
			expect(result.error.message).toContain("podman exited 125");
			expect(result.error.message).toContain("image not known");
			expect(result.error.message).not.toContain(SECRET.trim());
		}
	}, 120_000);

	test("linked in as the launcher's store makes the launcher refuse", async () => {
		const state = newState();

		symlinkSync(graphRoot, join(state, "storage"));
		const refused = await checkPodman(hostEnv(), state);

		expect(refused.isErr() && refused.error.message).toContain(`store directory ${join(state, "storage")}`);
	});

	test("recorded in the launcher's database, as a launch before the launcher had its own store left it, makes the launcher refuse", async () => {
		const state = newState();
		const runtimeDir = join(state, "run");

		mkdirSync(runtimeDir, { mode: 0o700 });
		mkdirSync(join(state, "storage"), { mode: 0o700 });
		await scratchPodman(scratch, { graphRoot, runRoot: join(runtimeDir, "containers"), database: join(state, "libpod"), runtimeDir }, "info");
		const refused = await checkPodman(hostEnv(), state);

		expect(refused.isErr() && refused.error.message).toContain(`graphroot ${graphRoot}`);
	});
});
