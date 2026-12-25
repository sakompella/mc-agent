import { basename, join } from "node:path";
import type { StepIo, Steps } from "./steps.ts";

const IMAGES = ["sandbox-image", "sandbox-probe-image"];

/** A test's limit in ms. Bun's own 5 s fails tests that take 0.2 s alone when the host is busy. */
const TEST_LIMIT = ["--timeout", "60000"];

const SANDBOX_TESTS = ["timeout", "1800", "bun", "test", "--cwd", "sandbox", ...TEST_LIMIT];

/** Builds the sandbox images with Nix, out-links in `scratch` (the run's scratch directory, from the checkout root), and loads them into the checkout's launcher store; quick once Nix has built them for these inputs. */
const loadImages = async (io: StepIo, scratch: string): Promise<boolean> => {
	for (const image of IMAGES) {
		const link = join(scratch, image);

		if (!(await io.run(["nix", "build", `.#${image}`, "--out-link", link]))) return false;

		if (!(await io.run(["bun", "sandbox/src/cli.ts", "load", link]))) return false;
	}

	return true;
};

/** True when no act runtime (`bun <root>/mcsdk/commands/act.ts DIR`) of the checkout at `root` runs, as none may after the sandbox's tests; any that does is ended, and the step fails naming it. */
const endActRuntimes = async (io: StepIo, root: string): Promise<boolean> => {
	const program = join(root, "mcsdk", "commands", "act.ts");
	const listed = await io.read(["ps", "-axww", "-o", "pid=,args="]);

	if (listed === undefined) throw new Error("ps failed, so the act runtimes left running are unknown");

	const left = listed.split("\n").flatMap((line) => {
		const [pid = "", executable = "", first] = line.trim().split(/\s+/);

		return basename(executable) === "bun" && first === program ? [{ pid, line: line.trim() }] : [];
	});

	if (left.length === 0) return true;
	await io.run(["kill", ...left.map((runtime) => runtime.pid)]);

	throw new Error(`act runtimes outlived the sandbox tests, now ended:\n${left.map((runtime) => runtime.line).join("\n")}`);
};

/**
 * Tests each of `packages` of the checkout at `root`. The sandbox's container tests need this checkout's images, which are Linux only: on Linux they are built and loaded first and
 * the tests require them, so a container test without its image fails instead of skipping; on a Mac (`platform` darwin) the other sandbox tests run. After the sandbox's tests no act runtime they started may still run.
 */
export const testSteps = async (steps: Steps, root: string, packages: readonly string[], platform: NodeJS.Platform, scratch: string): Promise<void> => {
	for (const name of packages) {
		if (name !== "sandbox") {
			await steps.step(`test ${name}`, (io) => io.run(["timeout", "900", "bun", "run", "--cwd", name, "test", ...TEST_LIMIT]));

			continue;
		}

		if (platform === "darwin") {
			steps.skip("images", "the sandbox images are Linux only");
			await steps.step("test sandbox", (io) => io.run(SANDBOX_TESTS));
		} else {
			await steps.step("images", (io) => loadImages(io, scratch));
			await steps.step("test sandbox", (io) => io.run(SANDBOX_TESTS, { env: { ...process.env, PATH: `/run/wrappers/bin:${process.env["PATH"] ?? ""}`, LAMO_REQUIRE_IMAGES: "1" } }));
		}

		await steps.step("act runtimes", (io) => endActRuntimes(io, root));
	}
};

/** Runs `training/`'s Python tests of the checkout at `root` with the locked dependencies. */
export const trainingStep = (steps: Steps, root: string): Promise<void> =>
	steps.step("test training", (io) => io.run(["timeout", "900", "uv", "run", "--locked", "pytest", "-q"], { cwd: join(root, "training") }));

/** A Gradle project: its directory, its project cache's directory name under the user's cache, and its detekt tasks. */
type GradleProject = { readonly dir: string; readonly cache: string; readonly detekt: readonly string[] };

const GRADLE_PROJECTS = new Map<string, GradleProject>([
	["mod", { dir: "mod", cache: "lamo-gradle", detekt: ["detektMain", "detektTest", "detektProbe"] }],
	["server-plugin", { dir: "server-plugin/lamo-telemetry", cache: "lamo-plugin-gradle", detekt: ["detektMain", "detektTest"] }],
]);

const userCache = (): string => process.env["XDG_CACHE_HOME"] || join(process.env["HOME"] ?? "", ".cache");

/** Runs Gradle `tasks` in `project` without Gradle or Kotlin daemons. The JDKs are the checkout's flake packages, so they move with its nixpkgs pin. */
const gradle = async (io: StepIo, root: string, project: GradleProject, tasks: readonly string[]): Promise<boolean> => {
	const jdk25 = await io.read(["nix", "build", "--no-link", "--print-out-paths", `${root}#jdk25`]);

	if (jdk25 === undefined) return false;
	const argv = ["timeout", "1800", "nix", "shell", `${root}#jdk21`, "--command", "./gradlew", "--no-daemon", "--project-cache-dir", join(userCache(), project.cache)];

	return io.run([...argv, `-Porg.gradle.java.installations.paths=${jdk25}`, "-Pkotlin.compiler.execution.strategy=in-process", ...tasks], { cwd: join(root, project.dir) });
};

/** Lints each of `projects` (`mod`, `server-plugin`) with detekt, then builds each. */
export const gradleSteps = async (steps: Steps, root: string, projects: readonly string[]): Promise<void> => {
	const known = projects.flatMap((name) => {
		const project = GRADLE_PROJECTS.get(name);

		return project === undefined ? [] : [{ name, project }];
	});

	for (const { name, project } of known) await steps.step(`detekt ${name}`, (io) => gradle(io, root, project, project.detekt));

	for (const { name, project } of known) await steps.step(`build ${name}`, (io) => gradle(io, root, project, ["build"]));
};
