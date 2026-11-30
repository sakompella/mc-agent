import { copyFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Result } from "better-result";
import { brokerSocketAt, type Container, hostPath, launch, runLabel, type SandboxSpec, WORKSPACE_MOUNT, workspaceUnder } from "./launcher.ts";
import type { Refused } from "./podman-host.ts";
import type { Manifest } from "./manifest.ts";
import type { InfrastructureResult } from "./resource-limits.ts";
import { type RunLayout, RuntimeFailed, type RuntimeOptions, startRuntime } from "./runtime.ts";
import type { StepFailure } from "./steps.ts";

/** Starts the program's container: the launcher's `launch` with the program's output on the caller's; a test may note more. */
export type LaunchProgram = (spec: SandboxSpec) => Promise<Result<Container<"inherit">, Refused>>;

export type ProgramRun = Omit<RuntimeOptions, "about"> & { program: string; set: Manifest["set"]; launch?: LaunchProgram };

/**
 * `program run`: starts a runtime, copies the program into its workspace as `program.ts`, runs it with `bun run` in a sandbox container on the run's broker socket,
 * and stops the runtime when it exits. The program takes control itself if it acts. `onStarted` gets a function that kills the container. Resolves with the program's exit code, the container's infrastructure result (a resource limit it hit), if any, and the runtime's cleanup steps that failed.
 */
export const runProgram = async (
	options: ProgramRun,
	onStarted: (kill: () => void) => void = () => undefined,
): Promise<Result<{ layout: RunLayout; code: number; infrastructure: InfrastructureResult | null; failures: StepFailure[] }, RuntimeFailed>> => {
	const runtime = await startRuntime({
		...options,
		about: { harness: "program-run", objective: `program run ${basename(options.program)}`, set: options.set, mainModel: null, timeCapS: null, tools: null, imageWindow: null },
	});

	if (runtime.isErr()) return Result.err(runtime.error);
	const { layout, stop } = runtime.value;

	const failed = async (message: string) => {
		await stop({ failed: message });

		return Result.err(new RuntimeFailed({ message }));
	};

	if (Result.try(() => copyFileSync(options.program, join(layout.workspace, "program.ts"))).isErr()) return failed(`cannot copy ${options.program} into the workspace`);

	const spec = workspaceUnder(options.runsRoot, layout.workspace).andThen((workspace) =>
		hostPath(layout.sdk).andThen((sdk) =>
			hostPath(layout.libraries).andThen((libraries) =>
				brokerSocketAt(layout.socket).map((brokerSocket): SandboxSpec => ({
					workspace,
					sdk,
					libraries,
					brokerSocket,
					interactive: false,
					image: options.image,
					command: ["bun", "run", `${WORKSPACE_MOUNT}/program.ts`],
					run: runLabel(layout.dir),
				})),
			),
		),
	);

	if (spec.isErr()) return failed(spec.error.message);
	const container = await (options.launch ?? ((named) => launch(named, "inherit")))(spec.value);

	if (container.isErr()) return failed(container.error.message);
	onStarted(() => void container.value.kill());
	const ended = await Promise.race([container.value.proc.exited.then((code) => ({ kind: "exit" as const, code })), runtime.value.failure.then((error) => ({ kind: "failure" as const, error }))]);

	if (ended.kind === "failure") {
		await container.value.kill();
		await container.value.proc.exited;

		return failed(ended.error.message);
	}

	const { code } = ended;
	const infrastructure = (await container.value.infrastructure) ?? null;

	const failures = await stop(infrastructure === null ? { exit: code } : { exit: code, infrastructure });

	return Result.ok({ layout, code, infrastructure, failures });
};
