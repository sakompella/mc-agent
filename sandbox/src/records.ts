/**
 * What a reader of a run's records imports (`docs/LOGS.md`, "Programming agent runs"): the types of the records the runtime writes, a parser for each, and the conversation's types.
 * The manifest, bash records and papercut lines name their schema version; a parser reads this version's and those from before versions since the REPL was removed, and refuses any other version and REPL-era records.
 */
export { RecordFromReplEra, RecordVersionUnknown, REPL_ERA_READERS } from "./record-parser.ts";

export { refusalKind } from "../../mcsdk/src/refusal.ts";

export { parseTraceLine, TraceLineInvalid, type TraceLine, type Json } from "./trace.ts";

export { parseRecordedManifest, ManifestInvalid, MANIFEST_VERSION, TRACE_SCHEMA, type Manifest, type HistoricalManifest, type RecordedManifest } from "./manifest.ts";

export { parseRecordedBashRecord, BashRecordInvalid, BASH_RECORD_VERSION, type BashRecord, type HistoricalBashRecord, type RecordedBashRecord, type BashStatus } from "./bash.ts";

export { parseRecordedPapercutLine, PapercutLineInvalid, PAPERCUT_LINE_VERSION, type PapercutLine, type HistoricalPapercutLine, type RecordedPapercutLine } from "./papercut-log.ts";

export { parsePauseLine, PauseLineInvalid, type PauseLine } from "./rate-limits.ts";

export { parseHostRecord, HostRecordInvalid, type HostRecord } from "./reconcile.ts";

export type { EntryRecord } from "@earendil-works/pi-durable";

export type { AssistantMessage, ImageContent, Message, TextContent, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";

import type { Message } from "@earendil-works/pi-ai";

/** The text of a user or tool-result message's content, its images left out. */
export const messageText = (content: Exclude<Message, { role: "assistant" }>["content"]): string =>
	Array.isArray(content) ? content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") : content;
