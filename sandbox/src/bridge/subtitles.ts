import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { present } from "../../../mcsdk/src/present.ts";
import type { SubtitleRow } from "../../../mcsdk/src/public.ts";
import type { BootId } from "./ids.ts";
import { bootId, TEXT, text } from "./ids.ts";

/**
 * The caption rows the client drew, as the lamo mod serves them (`mod/README.md` "Subtitles"). The mod numbers each change in the rows of its drawn
 * frames from 1 within its boot; one change holds every row drawn after it, so an empty one is a frame that drew none.
 */
export type SubtitleChange = { seq: number; rows: readonly SubtitleRow[] };

/** The last change the session has taken in. */
export type SubtitleCursor = { boot: BootId; seq: number };

/** As `ChatRead`: `oldest` is the number of the oldest change the mod still holds, or `newest + 1` when it holds none. */
export type SubtitleRead = { boot: BootId; oldest: number; newest: number; events: readonly SubtitleChange[] };

class BadSubtitles extends TaggedError("BadSubtitles")<{ message: string }> {}

/** The most rows a change carries. */
const MAX_ROWS = 8;

const WireRow = Type.Object({ text: Type.String({ minLength: 1 }), cue: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right")])) }, { additionalProperties: false });

const WireChange = Type.Object({ seq: Type.Integer({ minimum: 1 }), rows: Type.Array(WireRow, { maxItems: MAX_ROWS }) }, { additionalProperties: false });

const WireRead = Type.Object(
	{ boot: Type.String({ minLength: 1 }), oldest: Type.Integer({ minimum: 1 }), newest: Type.Integer({ minimum: 0 }), events: Type.Array(WireChange) },
	{ additionalProperties: false },
);

/** The body of `GET /subtitles`. Exactly these keys. */
export function parseSubtitleRead(raw: JsonValue): Result<SubtitleRead, BadSubtitles> {
	if (!Value.Check(WireRead, raw)) return Result.err(new BadSubtitles({ message: "GET /subtitles did not answer caption changes" }));

	return Result.ok({
		boot: bootId(raw.boot),
		oldest: raw.oldest,
		newest: raw.newest,
		events: raw.events.map(({ seq, rows }) => ({ seq, rows: rows.map((row) => present({ text: text(row.text, TEXT.message), cue: row.cue })) })),
	});
}

/** What a read adds to the journal: a gap when changes were dropped or the boot is new, then the changes after the cursor. */
type SubtitleIntake = { gap: { lost: number | null } | null; changes: readonly SubtitleChange[] };

/**
 * What a read of the mod's captions adds to the journal. The read was made `after` the cursor's number, or after 0 when the boot is not the cursor's.
 * A run's first read takes in only the newest change, the rows drawn now.
 */
export function subtitleIntake(cursor: SubtitleCursor | null, read: SubtitleRead): SubtitleIntake {
	const ordered = [...read.events].sort((a, b) => a.seq - b.seq);

	if (cursor === null) return { gap: null, changes: ordered.slice(-1) };

	if (cursor.boot !== read.boot) return { gap: { lost: null }, changes: ordered };
	const lost = Math.max(0, read.oldest - 1 - cursor.seq);

	return { gap: lost > 0 ? { lost } : null, changes: ordered.filter((change) => change.seq > cursor.seq) };
}
