import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fieldOf, isFields, type Json } from "@lamo/core/json";
import { pythonStr, pythonStrip } from "@lamo/core/python-text";
import { type EntryRecord, type ImageContent, type Message, messageText, type ToolResultMessage } from "../../../sandbox/src/records.ts";
import type { Moment, ToolMoment } from "../wire.ts";

export const blobName = (base64: string): string => createHash("sha256").update(base64).digest("hex");

const imageLook = (at: number, image: ImageContent, via: string, label: string, call: string): Moment => ({ kind: "look", at, image: blobName(image.data), via, label, call });

const BATCH_HEADER = /^\[(\d+)\] (\S+)( \(error\))?\n\n?$/;

type ResultPart = ToolResultMessage["content"][number];

interface Call {
	readonly id: string;
	readonly name: string;
	readonly arguments: { readonly [key: string]: Json };
	readonly at: number;
}

/** The calls a `parallel` call made, in call order, each with its arguments and the part of the result that is its own. */
const batchMoments = (call: Call, content: ReadonlyArray<ResultPart>, end: number): ReadonlyArray<Moment> => {
	const uses = call.arguments["tool_uses"];
	const parts = new Map<number, { readonly ok: boolean; readonly own: Array<ResultPart> }>();
	let current: Array<ResultPart> | undefined;

	for (const part of content) {
		const header = part.type === "text" ? BATCH_HEADER.exec(part.text) : null;

		if (header !== null) {
			current = [];
			parts.set(Number(header[1]), { ok: header[3] === undefined, own: current });
		} else if (current !== undefined) {
			current.push(part);
		}
	}

	return (Array.isArray(uses) ? uses : []).flatMap((use: Json, index): ReadonlyArray<Moment> => {
		const { ok, own } = parts.get(index) ?? { ok: false, own: [] };
		const isUse = isFields(use);
		const name = isUse ? pythonStr(fieldOf(use, "recipient_name") ?? "?") : "?";
		const args = isUse && fieldOf(use, "parameters") ? (fieldOf(use, "parameters") ?? {}) : {};
		const nested = `${call.id}.${index}`;
		const tool: ToolMoment = { kind: "tool", id: nested, at: call.at, end, name, args, ok, result: messageText(own), batch: call.id, index };
		const images = own.flatMap((part) => (part.type === "image" ? [imageLook(end, part, name, pythonStr(fieldOf(args, "path") ?? ""), nested)] : []));

		return [tool, ...images];
	});
};

/** Calls from one message run in order, so a call waits for those before it; its own run is the `durationMs` the tool measured, ending at the result. */
const toolMoments = (call: Call, result: ToolResultMessage): ReadonlyArray<Moment> => {
	const content = result.content;
	const end = result.timestamp;
	const began = result.durationMs === undefined ? call.at : Math.max(call.at, end - result.durationMs);
	const tool: ToolMoment = { kind: "tool", id: call.id, at: began, end, name: call.name, args: call.arguments, ok: !result.isError, result: messageText(content) };

	if (call.name === "parallel") return [tool, ...batchMoments({ ...call, at: began }, content, end)];
	const label = pythonStr(call.arguments["path"] ?? "");

	return [tool, ...content.flatMap((part) => (part.type === "image" ? [imageLook(end, part, call.name, label, call.id)] : []))];
};

/** How long `sqlite3.connect` waits for a lock, as when another reader is recovering the WAL index. */
const PYTHON_BUSY_TIMEOUT_MS = 5000;

const MAIN_CONVERSATION = "SELECT record FROM entries WHERE conversation_id = (SELECT min(id) FROM conversations WHERE owner_conversation_id IS NULL) ORDER BY id";

export const records = (path: string, query: string): ReadonlyArray<EntryRecord> => {
	const db = new Database(path, { readonly: true });

	try {
		db.run(`PRAGMA busy_timeout = ${PYTHON_BUSY_TIMEOUT_MS}`);

		if (db.query("SELECT 1 FROM sqlite_master WHERE name = 'entries'").get() === null) return [];

		// SAFETY: pi-durable writes `record` as its own EntryRecord JSON, and this reader runs against the pi-durable version the sandbox pins.
		return db
			.query<{ record: string }, []>(query)
			.all()
			.map((row) => JSON.parse(row.record) as EntryRecord);
	} finally {
		db.close();
	}
};

/** The main conversation: events, the model's words and thinking, and each tool call joined to its result. A run that has not made its store yet has none. */
export const readSession = (path: string): Array<Moment> => {
	if (!existsSync(path)) return [];
	const calls = new Map<string, Call>();
	const messages: ReadonlyArray<Message> = records(path, MAIN_CONVERSATION).flatMap((entry) => entry.model ?? []);

	return messages.flatMap((message): ReadonlyArray<Moment> => {
		switch (message.role) {
			case "user":
				return [{ kind: "event", at: message.timestamp, text: messageText(message.content) }];
			case "assistant": {
				const done = message.timestamp + (message.durationMs ?? 0);
				const text = message.content.flatMap((part) => (part.type === "text" && pythonStrip(part.text) !== "" ? [part.text] : [])).join("\n\n");
				const thinking = message.content.flatMap((part) => (part.type === "thinking" && pythonStrip(part.thinking) !== "" ? [pythonStrip(part.thinking)] : [])).join("\n\n");

				for (const part of message.content) {
					if (part.type === "toolCall") calls.set(part.id, { id: part.id, name: part.name, arguments: part.arguments, at: done });
				}

				return text !== "" || thinking !== "" ? [{ kind: "words", at: done, text, thinking }] : [];
			}

			case "toolResult": {
				const call = calls.get(message.toolCallId);

				if (call === undefined) return [];
				calls.delete(message.toolCallId);

				return toolMoments(call, message);
			}

			case "system":
				return [];
		}
	});
};

const sessionImages = new Map<string, { readonly stamp: string; readonly images: ReadonlyMap<string, ImageContent> }>();

/** Every image in the session store by its name (`blobName`); `stamp` names the store's state. */
export const imagesIn = (session: string, state: string): ReadonlyMap<string, ImageContent> => {
	const cached = sessionImages.get(session);

	if (cached !== undefined && cached.stamp === state) return cached.images;
	const images = new Map<string, ImageContent>();

	for (const message of records(session, "SELECT record FROM entries").flatMap((entry) => entry.model ?? [])) {
		if (message.role === "system" || !Array.isArray(message.content)) continue;

		for (const part of message.content) if (part.type === "image") images.set(blobName(part.data), part);
	}

	sessionImages.set(session, { stamp: state, images });

	return images;
};
