import { Type } from "@earendil-works/pi-ai";
import { Result } from "better-result";
import type { ControlSessionId } from "./ids.ts";
import type { InputBody } from "./bridge-port.ts";
import { PortError, type PortResult } from "./port.ts";

/** The mod's control session messages that both the lease keeper and the rest of the control session read (mod/README.md, "Control session"). */
export const LeaseBody = Type.Object({ id: Type.String(), expiresAtMs: Type.Number() });

export const Stamp = { boot: Type.String(), nowMs: Type.Number() };

export const Acquired = Type.Object({ ...Stamp, session: Type.String(), generation: Type.Integer(), lease: LeaseBody });

export const Renewed = Type.Object({ ...Stamp, generation: Type.Integer(), lease: LeaseBody });

export const Reasons = Type.Union(
	["no-session", "foreign-session", "lease-expired", "stale-generation", "bad-sequence", "expired", "queue-full", "bad-request", "stale-screen", "screen-not-clickable"].map((s) => Type.Literal(s)),
);

export const ControlRefusal = Type.Object({ ...Stamp, result: Type.Literal("rejected"), reason: Reasons });

export type ControlBody =
	| { leaseMs: number }
	| { session: ControlSessionId; leaseId: string; leaseMs: number }
	| { session: ControlSessionId }
	| { session: ControlSessionId; generation: number; sequence: number; commandId: string; deadlineMs: number; input: InputBody };

/** One request to the mod: a GET without a body, a JSON POST with one. */
export type ControlRequest = (path: string, body?: ControlBody) => PortResult<Response>;

export type Connection = { baseUrl: string; token: string; timeoutMs: number };

/** Requests to the mod at `baseUrl` with its token, each given up after `timeoutMs`. */
export const controlRequest =
	(connection: Connection, send: (input: string, init: RequestInit) => Promise<Response> = globalThis.fetch): ControlRequest =>
	(path, body) =>
		Result.tryPromise({
			try: () =>
				send(
					`${connection.baseUrl}${path}`,
					body === undefined
						? { headers: { Authorization: `Bearer ${connection.token}` }, signal: AbortSignal.timeout(connection.timeoutMs) }
						: {
								method: "POST",
								headers: { Authorization: `Bearer ${connection.token}`, "Content-Type": "application/json" },
								body: JSON.stringify(body),
								signal: AbortSignal.timeout(connection.timeoutMs),
							},
				),
			catch: (error) => new PortError({ message: `${body === undefined ? "GET" : "POST"} ${path}: ${String(error)}` }),
		});
