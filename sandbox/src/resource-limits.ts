import { type Static, Type } from "typebox";

export const ResourceLimits = Type.Object({
	memoryBytes: Type.Number(),
	pids: Type.Number(),
	/** The CPUs' worth of time the container may use; manifests from before the limit lack it. */
	cpus: Type.Optional(Type.Number()),
	fileBytes: Type.Number(),
	/** The open file descriptors of each process; manifests from before the limit lack it. */
	openFiles: Type.Optional(Type.Number()),
	workspaceSoftBytes: Type.Number(),
	workspaceSoftEntries: Type.Number(),
	workspaceSampleMs: Type.Number(),
	brokerRequestsInFlight: Type.Number(),
	brokerRefusalsPerWindow: Type.Number(),
	brokerRefusalWindowMs: Type.Number(),
	brokerResponseBytes: Type.Number(),
});

/** Baselines and headroom are recorded in sandbox/README.md. */
export const RESOURCE_LIMITS = {
	memoryBytes: 512 * 1024 * 1024,
	pids: 128,
	cpus: 2,
	fileBytes: 64 * 1024 * 1024,
	openFiles: 1024,
	workspaceSoftBytes: 256 * 1024 * 1024,
	workspaceSoftEntries: 10_000,
	workspaceSampleMs: 1000,
	brokerRequestsInFlight: 16,
	brokerRefusalsPerWindow: 32,
	brokerRefusalWindowMs: 1000,
	brokerResponseBytes: 16 * 1024 * 1024,
} as const satisfies Static<typeof ResourceLimits>;

export type ResourceLimit = "memory" | "pids" | "workspace";

export type InfrastructureResult = { kind: "ResourceLimit"; resource: ResourceLimit } | { kind: "ContainerExit"; code: number; message: string };
