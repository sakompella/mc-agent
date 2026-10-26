import type { BrokerRequest, Outcome, Applied, InteractCore, ClickArgs } from "./public.ts";

type InteractRequest = Extract<BrokerRequest, { kind: "interact" | "gui.click" }>;

export const interactCore = (act: (request: InteractRequest) => Promise<Outcome<Applied>>): InteractCore => ({
	interact: (input) => act({ kind: "interact", input }),
	gui: Object.freeze({ click: (args: ClickArgs) => act({ kind: "gui.click", ...args }) }),
});
