/** Runtime tool names, shared by tool policy and fork request validation. */
export const TOOL_NAMES = ["bash", "read", "write", "edit"] as const;

export type ToolName = (typeof TOOL_NAMES)[number];
