import type { Outcome, Applied, Held, InteractCore, ClickArgs } from "./public.ts";
import type { BrokerRequest } from "./public-broker.ts";

type InteractRequest = Extract<BrokerRequest, { kind: "interact" | "gui.click" }>;

export const interactCore = (
	act: (request: InteractRequest) => Promise<Outcome<Applied>>,
	hold: (request: Extract<InteractRequest, { kind: "interact" }>) => Promise<Outcome<Held>>,
): InteractCore => ({
	// SAFETY: a held button answers `Held` and a click or a key `Applied`, which is the type `interact` gives each input.
	interact: (input) => ("hold" in input ? hold({ kind: "interact", input }) : act({ kind: "interact", input })) as never,
	gui: Object.freeze({ click: (args: ClickArgs) => act({ kind: "gui.click", ...args }) }),
});
