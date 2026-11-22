import type { ScreenCues, ScreenOverlay } from "../../../mcsdk/src/public.ts";
import { present } from "../../../mcsdk/src/present.ts";
import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";

/** The drawn action cues the mod names in a frame (`mod/README.md`, "Screen cues"). */
export type Cues = ScreenCues;

class BadScreenCues extends TaggedError("BadScreenCues")<{ message: string }> {}

/** The longest action bar, title or subtitle the mod sends, in characters. */
const MAX_TEXT = 120;

const Eighths = Type.Integer({ minimum: 0, maximum: 8 });

const DrawnEighths = Type.Integer({ minimum: 1, maximum: 8 });

const Text = Type.String({ minLength: 1, maxLength: MAX_TEXT });

const OVERLAY_NAMES = { fire: "fire", water: "water", powder_snow: "powderSnow", in_wall: "inWall", portal: "portal" } as const satisfies Record<string, ScreenOverlay>;

/** The body of `GET /screen-cues`. Exactly these keys, and only the ones the frame draws. */
const ScreenCuesSchema = Type.Object(
	{
		crack: Type.Optional(Type.Integer({ minimum: 0, maximum: 9 })),
		attack: Type.Optional(Type.Object({ where: Type.Union([Type.Literal("crosshair"), Type.Literal("hotbar")]), eighths: Eighths }, { additionalProperties: false })),
		overlays: Type.Optional(Type.Array(Type.Union(Object.keys(OVERLAY_NAMES).map((name) => Type.Literal(name))), { minItems: 1, maxItems: 5, uniqueItems: true })),
		furnace: Type.Optional(Type.Object({ flame: Type.Optional(DrawnEighths), arrow: Type.Optional(DrawnEighths) }, { additionalProperties: false })),
		action_bar: Type.Optional(Text),
		title: Type.Optional(Text),
		subtitle: Type.Optional(Text),
	},
	{ additionalProperties: false },
);

/** The mod's answer: each cue it leaves out is absent, and no overlays is an empty list. */
export function parseScreenCues(raw: JsonValue): Result<Cues, BadScreenCues> {
	if (!Value.Check(ScreenCuesSchema, raw)) return Result.err(new BadScreenCues({ message: "GET /screen-cues did not answer screen cues" }));

	return Result.ok(
		present({
			crack: raw.crack,
			attack: raw.attack === undefined ? undefined : { where: raw.attack.where, eighths: raw.attack.eighths },
			overlays: (raw.overlays ?? []).map((name) => OVERLAY_NAMES[name]),
			furnace: raw.furnace === undefined ? undefined : present({ flame: raw.furnace.flame, arrow: raw.furnace.arrow }),
			actionBar: raw.action_bar,
			title: raw.title,
			subtitle: raw.subtitle,
		}),
	);
}
