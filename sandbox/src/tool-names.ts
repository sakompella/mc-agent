/** Runtime tool names, shared by tool policy and fork request validation. */
export const TOOL_NAMES = ["parallel", "bash", "read", "write", "edit", "program_run", "program_status", "program_cancel"] as const;

export type ToolName = (typeof TOOL_NAMES)[number];
