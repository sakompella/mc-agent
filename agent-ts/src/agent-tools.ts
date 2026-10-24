import { Type } from "@earendil-works/pi-ai";
import type { Result } from "better-result";
import { CAREFUL_LAYERS, CRUISE_LAYERS } from "./describe.ts";
import type { ActionMode, MotorIntent, Rect01 } from "../../sandbox/src/bridge/domain.ts";
import { degrees, HOTBAR_KEYS, INTERACT_MS, LOOK_OVER_MS } from "../../sandbox/src/bridge/domain.ts";
import { type AgentTool, type AsyncTool, type BlockingTool, ToolRefusal } from "./tools.ts";

/** What the tools need from the running agent. The runtime implements it. */
export interface ToolHost {
	setInstruction(text: string, seconds: number, region: Rect01 | null): Promise<Result<string, ToolRefusal>>;
	stopMovement(): Promise<Result<string, ToolRefusal>>;
	switchMode(mode: ActionMode): Promise<Result<string, ToolRefusal>>;
	direct(intent: MotorIntent, why: string): Promise<Result<string, ToolRefusal>>;
	handOffToGui(instruction: string | null): Promise<Result<string, ToolRefusal>>;
	notes(text: string | null): Promise<Result<string, ToolRefusal>>;
	recall(query: string, limit: number): Promise<Result<string, ToolRefusal>>;
	say(text: string, claim: boolean): Promise<Result<string, ToolRefusal>>;
	reconsider(seconds: number): Promise<Result<string, ToolRefusal>>;
}

const Region = Type.Optional(Type.Object({ x: Type.Number({ minimum: 0, maximum: 1 }), y: Type.Number({ minimum: 0, maximum: 1 }), w: Type.Number({ minimum: 0, maximum: 1 }), h: Type.Number({ minimum: 0, maximum: 1 }) }, { description: "A part of the picture to keep in view, in 0 to 1 of its width and height." }));

const oneOf = <T extends number>(values: readonly T[]) => Type.Union(values.map((v) => Type.Literal(v)));

const move = (host: ToolHost): AsyncTool<ReturnType<typeof moveSchema>> => ({
	kind: "async",
	touchesGame: true,
	name: "move",
	description: `Tell the agent where to go, in a short plain instruction about what you can see, such as 'walk to the oak trunk straight ahead' or 'keep the other player in view'. It follows the instruction from the live picture and keeps going until the time runs out, you give another instruction or stop, or something happens. In cruise: ${CRUISE_LAYERS} In careful: ${CAREFUL_LAYERS} Replies at once; the result comes later as an event. A new instruction replaces the old one.`,
	parameters: moveSchema(),
	start: (args) => host.setInstruction(args.instruction, args.seconds ?? 20, args.region ?? null),
});

const moveSchema = () => Type.Object({ instruction: Type.String({ minLength: 1, maxLength: 300 }), seconds: Type.Optional(Type.Number({ minimum: 3, maximum: 120, description: "How long the instruction lasts. Default 20." })), region: Region });

const stop = (host: ToolHost): AsyncTool<ReturnType<typeof Type.Object<Record<string, never>>>> => ({
	kind: "async",
	touchesGame: true,
	name: "stop",
	description: "Stop moving now: release every key and clear the movement instruction. Also takes the input back from the GUI controller.",
	parameters: Type.Object({}),
	start: () => host.stopMovement(),
});

const modeSchema = () => Type.Object({ mode: Type.Union([Type.Literal("cruise"), Type.Literal("careful")]) });

const mode = (host: ToolHost): AsyncTool<ReturnType<typeof modeSchema>> => ({
	kind: "async",
	touchesGame: true,
	name: "mode",
	description: `Choose how you act under your instruction, cruise or careful. In cruise: ${CRUISE_LAYERS} In careful: ${CAREFUL_LAYERS} With an instruction standing, a switch ends the input that is running, the instruction stands, and the other mode follows it from the next picture; with none, a switch only sets the mode. The reply says which mode is now in force.`,
	parameters: modeSchema(),
	start: (args) => host.switchMode(args.mode),
});

const interactSchema = () => Type.Object({ button: Type.Union([Type.Literal("attack"), Type.Literal("use")]), ms: oneOf(INTERACT_MS), why: Type.Optional(Type.String({ maxLength: 200 })) });

const interact = (host: ToolHost): AsyncTool<ReturnType<typeof interactSchema>> => ({
	kind: "async",
	touchesGame: true,
	name: "interact",
	description: "Hold the attack (break, hit) or use (place, open) button for 250, 500, 1000, 2000 or 5000 ms while looking at something. Letting go loses the progress of breaking a block, so hold long enough in one call: a log by hand needs about 3 s. Replies at once; the result comes later as an event.",
	parameters: interactSchema(),
	start: (args) => host.direct({ kind: "hold-interaction", button: args.button, duration: args.ms, anchor: null }, args.why ?? args.button),
});

const lookSchema = () =>
	Type.Object({
		yaw_degrees: Type.Integer({ minimum: -90, maximum: 90, description: "Change of facing: positive turns right, negative left." }),
		pitch_degrees: Type.Optional(Type.Integer({ minimum: -45, maximum: 45, description: "Change of view angle: positive looks down, negative looks up. 0 keeps it." })),
		over_ms: Type.Optional(oneOf(LOOK_OVER_MS)),
	});

const look = (host: ToolHost): AsyncTool<ReturnType<typeof lookSchema>> => ({
	kind: "async",
	touchesGame: true,
	name: "look",
	description:
		"Turn the camera by a bounded angle, relative to where it points now. Positive yaw turns right, negative left. Positive pitch looks down, negative up; to level the view again, turn the pitch back by the same amount. Replies at once; the result comes later as an event.",
	parameters: lookSchema(),
	start: (args) => host.direct({ kind: "look", yaw: degrees(args.yaw_degrees), pitch: degrees(args.pitch_degrees ?? 0), overMs: args.over_ms ?? 0 }, "look"),
});

const lookAround = (start: () => Promise<Result<string, ToolRefusal>>): AsyncTool<ReturnType<typeof Type.Object<Record<string, never>>>> => ({
	kind: "async",
	touchesGame: true,
	name: "look_around",
	description:
		"Turn the camera right by 90 degrees four times in a row, ending the way it started, and get one picture after each turn, in order, in one event. Use it to see all round you from where you stand. The pictures show only those four views. It ends early, and says how many turns it did, if another action, an instruction, a stop or a menu comes first. Replies at once; the result comes later as an event.",
	parameters: Type.Object({}),
	start,
});

const pressSchema = () => Type.Object({ key: Type.Union([Type.Literal("inventory"), Type.Literal("close_screen"), Type.Literal("respawn"), ...HOTBAR_KEYS.map((k) => Type.Literal(k))]) });

const press = (host: ToolHost): AsyncTool<ReturnType<typeof pressSchema>> => ({
	kind: "async",
	touchesGame: true,
	name: "press",
	description: "Press one key: open the inventory, close a screen, respawn, or pick a hotbar slot. Replies at once; the result comes later as an event.",
	parameters: pressSchema(),
	start: (args) => host.direct({ kind: "tap", key: args.key }, args.key),
});

const guiSchema = () => Type.Object({ instruction: Type.Optional(Type.String({ maxLength: 300 })) });

const gui = (host: ToolHost): AsyncTool<ReturnType<typeof guiSchema>> => ({
	kind: "async",
	touchesGame: true,
	name: "gui",
	description:
		"Hand the screen to the GUI controller, which works menus (inventory, chests, crafting) from the picture with bounded clicks and keys. Say what you want done, such as 'put the logs in the chest'. It takes over whenever a menu opens on its own. Replies at once; its outcome comes later as an event.",
	parameters: guiSchema(),
	start: (args) => host.handOffToGui(args.instruction ?? null),
});

const notesSchema = () => Type.Object({ text: Type.Optional(Type.String({ maxLength: 6000, description: "The whole new text. Leave it out to read the notes." })) });

const notes: (host: ToolHost) => BlockingTool<ReturnType<typeof notesSchema>> = (host) => ({
	kind: "blocking",
	replay: "safe",
	name: "notes",
	description:
		"Your scratchpad: what you are doing and why, what to come back to, what failed, where you left things. Writing replaces the whole text. The harness keeps it exactly as you wrote it and shows it again after every compaction and every so many turns. Leave out the text to read it.",
	parameters: notesSchema(),
	run: (args) => host.notes(args.text ?? null),
});

const recallSchema = () => Type.Object({ query: Type.String({ minLength: 1, maxLength: 200 }), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 40 })) });

const recall: (host: ToolHost) => BlockingTool<ReturnType<typeof recallSchema>> = (host) => ({
	kind: "blocking",
	replay: "safe",
	name: "recall",
	description: "Search your own journal: what you saw and did, your notes, events and what players wrote, including the parts that were compacted out of this conversation. Returns the matching lines.",
	parameters: recallSchema(),
	run: (args) => host.recall(args.query, args.limit ?? 12),
});

const saySchema = () => Type.Object({ text: Type.String({ minLength: 1, maxLength: 256 }), claim: Type.Optional(Type.Boolean({ description: "True when you are claiming you finished something. Evaluators check such claims." })) });

const say: (host: ToolHost) => BlockingTool<ReturnType<typeof saySchema>> = (host) => ({
	kind: "blocking",
	replay: "unsafe",
	name: "say",
	description: "Say something in the game chat, where every player sees it. At most 256 characters. Set claim when you say you are done with something; evaluators check claims.",
	parameters: saySchema(),
	run: (args) => host.say(args.text, args.claim === true),
});

const reconsiderSchema = () => Type.Object({ seconds: Type.Integer({ minimum: 5, maximum: 300 }) });

const reconsider = (host: ToolHost, endsTurn: boolean): BlockingTool<ReturnType<typeof reconsiderSchema>> => ({
	kind: "blocking",
	replay: "safe",
	name: "reconsider",
	description: `Choose how long to wait, 5 to 300 seconds, before you get a turn if nothing happens and nothing is running for you, instead of the usual 30. Anything that reaches you before then ends the choice; choose again if you still want it. It has no effect while an instruction or an input is running.${endsTurn ? " Your turn ends when it succeeds." : ""}`,
	endsTurn,
	parameters: reconsiderSchema(),
	run: (args) => host.reconsider(args.seconds),
});

/** The tools of test switches. Each is left out unless its function is given. */
export type SwitchedTools = { lookAround?: (() => Promise<Result<string, ToolRefusal>>) | undefined; reconsiderEndsTurn?: boolean };

/** Every tool, bound to a host. */
// SAFETY: each tool is an AgentTool over its own parameters; the array erases that parameter type, and only register() reads it back.
export const agentTools = (host: ToolHost, switched: SwitchedTools = {}): AgentTool[] => [move(host), mode(host), stop(host), interact(host), look(host), ...(switched.lookAround === undefined ? [] : [lookAround(switched.lookAround)]), press(host), gui(host), notes(host), recall(host), say(host), reconsider(host, switched.reconsiderEndsTurn === true)] as AgentTool[];

export { ToolRefusal };
