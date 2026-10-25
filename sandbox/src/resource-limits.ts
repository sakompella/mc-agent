/** Baselines and headroom are recorded in README.md, Resource limits. */
export const RESOURCE_LIMITS = {
	memoryBytes: 512 * 1024 * 1024,
	pids: 128,
	fileBytes: 64 * 1024 * 1024,
	workspaceSoftBytes: 256 * 1024 * 1024,
	workspaceSoftEntries: 10_000,
	workspaceSampleMs: 1000,
	brokerRequestsInFlight: 16,
	brokerResponseBytes: 16 * 1024 * 1024,
} as const;

export type ResourceLimit = "memory" | "pids" | "file-size" | "workspace";

export type InfrastructureResult = { kind: "ResourceLimit"; resource: ResourceLimit } | { kind: "ContainerExit"; code: number; message: string };
