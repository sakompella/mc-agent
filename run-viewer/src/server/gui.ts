import { statSync } from "node:fs";
import { join } from "node:path";
import { Option, Schema } from "effect";
import type { GuiTimeline } from "@lamo/tools/gui-state";
import { guiTimeline } from "@lamo/tools/replay-gui";
import { readText } from "./python.ts";

/** The recording player's GUI from a run's replay (`recordings.replay` in its `run.json`, docs/LIVE_TESTS.md, "Replays"). Privileged: the agent never sees it. */

export class GuiUnavailable extends Schema.TaggedError<GuiUnavailable>()("GuiUnavailable", { reason: Schema.String }) {}

const ReplayFacts = Schema.Struct({ recordings: Schema.optionalKey(Schema.Struct({ replay: Schema.optionalKey(Schema.NullOr(Schema.Struct({ file: Schema.String }))) })) });

const KEPT = 8;

const timelines = new Map<string, GuiTimeline>();

/** The GUI timeline of run `id`'s replay, decoded once per version of the file; a run with no run record or no replay is unavailable, with the reason. */
export const guiOf = async (evalsRoot: string, id: string): Promise<GuiTimeline | GuiUnavailable> => {
	const text = readText(join(evalsRoot, id, "run.json"));

	if (text === undefined) return new GuiUnavailable({ reason: `run ${id} has no run record` });
	const file = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(ReplayFacts))(text))?.recordings?.replay?.file;

	if (file === undefined || file === null) return new GuiUnavailable({ reason: `run ${id} has no replay` });
	const path = join(evalsRoot, id, file);
	const stat = statSync(path, { throwIfNoEntry: false, bigint: true });

	if (stat === undefined) return new GuiUnavailable({ reason: `run ${id}'s replay ${file} is missing` });
	const key = `${path}:${stat.mtimeNs}`;
	const kept = timelines.get(key) ?? (await guiTimeline(path));

	if (timelines.size >= KEPT && !timelines.has(key)) timelines.delete(timelines.keys().next().value ?? "");
	timelines.set(key, kept);

	return kept;
};
