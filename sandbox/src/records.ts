/** What a reader of a run's records imports (`docs/LOGS.md`, "Programming agent runs"): the types of the records the runtime writes, a parser for each, and the conversation's types. */
export { parseTraceLine, TraceLineInvalid, type TraceLine, type Json } from "./trace.ts";

export { parseManifest, ManifestInvalid, TRACE_SCHEMA, type Manifest } from "./manifest.ts";

export { parseBashRecord, BashRecordInvalid, type BashRecord, type BashStatus } from "./bash.ts";

export { parsePapercutLine, PapercutLineInvalid, type PapercutLine } from "./runtime.ts";

export { parsePauseLine, PauseLineInvalid, type PauseLine } from "./rate-limits.ts";

export { parseHostRecord, HostRecordInvalid, type HostRecord } from "./reconcile.ts";

export type { EntryRecord } from "@earendil-works/pi-durable";

export type { AssistantMessage, ImageContent, Message, TextContent, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";

import type { Message } from "@earendil-works/pi-ai";

/** The text of a user or tool-result message's content, its images left out. */
export const messageText = (content: Exclude<Message, { role: "assistant" }>["content"]): string =>
	Array.isArray(content) ? content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") : content;
