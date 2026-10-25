/** Runtime tool names, shared by tool policy and fork request validation. */
export const TOOL_NAMES = ["parallel", "bash", "repl_eval", "program_run", "program_status", "program_cancel", "papercut", "say", "view_image"] as const;

export type ToolName = (typeof TOOL_NAMES)[number];
