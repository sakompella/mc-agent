import type { InteractInput, Outcome, Applied, InteractCore, ClickArgs } from "./public.ts";

export type { Button, Key, InteractInput, GuiTarget, ClickArgs, InteractCore } from "./public.ts";

export type InteractRequest = { kind: "interact"; input: InteractInput } | ({ kind: "gui.click" } & ClickArgs);

export const interactCore = (act: (request: InteractRequest) => Promise<Outcome<Applied>>): InteractCore => ({
	interact: (input) => act({ kind: "interact", input }),
	gui: Object.freeze({ click: (args: ClickArgs) => act({ kind: "gui.click", ...args }) }),
});
