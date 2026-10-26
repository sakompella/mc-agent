import { AsyncLocalStorage } from "node:async_hooks";

const services = new AsyncLocalStorage<string>();

/** Runs one model call, so that every request it makes counts under `service`. */
export const inModelCall = <T>(service: string, run: () => T): T => services.run(service, run);

/** The service of the model call this code runs in, or "unknown" outside one. */
export const currentService = (): string => services.getStore() ?? "unknown";
