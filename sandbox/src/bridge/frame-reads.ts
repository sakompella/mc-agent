import type { JsonValue } from "@earendil-works/chord";
import { Result } from "better-result";
import { type Answer, jsonOf } from "./bridge-answer.ts";
import { parseAround } from "./around.ts";
import { parseCrosshair } from "./crosshair.ts";
import { type FrameSize, parseEntities } from "./entities.ts";
import { type Ahead, DEFAULT_AHEAD, DEFAULT_FROM, type GridFrom, parseHeightGrid } from "./height-grid.ts";
import type { BridgeFrame, PortError } from "./port.ts";
import { parseScreenCues } from "./screen-cues.ts";
import { parseSurfaces } from "./surfaces.ts";

/** A read the mod answered 400, which the port then stops asking for. [query] is what followed the path. */
export type ReadRefusal = { path: string; query: string; status: number };

/** The mod's reads that come with a frame, each at its own endpoint, each switched on by its own run option. */
const READ_NAMES = ["heightGrid", "crosshair", "entities", "visibleSurfaces", "around", "screenCues"] as const;

export type ReadName = (typeof READ_NAMES)[number];

const READ_PATH: Record<ReadName, string> = {
	heightGrid: "/height-grid",
	crosshair: "/crosshair",
	entities: "/entities",
	visibleSurfaces: "/visible-surfaces",
	around: "/around",
	screenCues: "/screen-cues",
};

/** The run options that switch the mod's frame reads on and shape their queries. */
export type FrameReadOptions = {
	/** Ask the mod for its height grid with every frame (a run spec's `agent.reads` with `heightGrid`). Off by default: then `/height-grid` is never requested. */
	heightGrid?: boolean;
	/** With the height grid, also ask for the name of what the rays met in each column (`?names=1`). The run enables names with the grid unless `--no-grid-names` is set. */
	gridNames?: boolean;
	/** With the height grid, ask for this many cells ahead, 5 to 10 (`agent.height_grid.ahead`, `&ahead=K`). Unset or 5: the request does not say, and the mod gives 5. */
	gridAhead?: Ahead | null;
	/** First forward rank, 0 for the own column and its neighbours, or 1 by default. */
	gridFrom?: GridFrom;
	/** Told once per read when the mod refuses its request with a 400 (a mod older than the query, say): the read is then not asked again. Default: nobody is told. */
	onRefusedRead?: (refusal: ReadRefusal) => void;
	/** The same for the crosshair target (`crosshair`, `/crosshair`). */
	crosshair?: boolean;
	/** The same for the entities in view (`entities`, `/entities`). */
	entities?: boolean;
	/** `entities` asks the mod to name the visible dropped items it can (`&items=1`). */
	itemNames?: boolean;
	/** The same for the visible block surfaces (`visibleSurfaces`, `/visible-surfaces`). */
	visibleSurfaces?: boolean;
	/** The same for what is in sight in every direction (`around`, `/around`; relaxed sight, ADR-0052). With `coordinates` the request also asks for where each thing is (`&position=1`). */
	around?: boolean;
	/** Ask the mod for the player's feet from the world spawn with every frame (`&position=1`, the `coordinates` read). Off by default: then the frame request does not say, and the mod sends no position. */
	coordinates?: boolean;
	/** The same for the drawn action cues (`screenCues`, `/screen-cues`). */
	screenCues?: boolean;
};

/** The reads of one frame, each null when it is off, absent, refused or unreadable. */
export type FrameReadings = Pick<BridgeFrame, ReadName>;

/** The mod's reads that come with a frame: which are switched on, what each asks, and the ones the mod lacks or refused, which are not asked again. */
export class FrameReads {
	private readonly endpoints: Record<ReadName, "off" | "on" | "absent" | "refused">;

	constructor(
		private readonly options: FrameReadOptions,
		private readonly get: (path: string) => Promise<Result<Answer, PortError>>,
	) {
		const switched = (on: boolean | undefined) => (on === true ? "on" : "off");
		this.endpoints = {
			heightGrid: switched(options.heightGrid),
			crosshair: switched(options.crosshair),
			entities: switched(options.entities),
			visibleSurfaces: switched(options.visibleSurfaces),
			around: switched(options.around),
			screenCues: switched(options.screenCues),
		};
	}

	/** The reads still switched on, which a frame should carry. */
	awaited(): ReadName[] {
		return READ_NAMES.filter((name) => this.endpoints[name] === "on");
	}

	/** Asks every read once for no frame, which starts its lease on the mod. */
	async start(): Promise<void> {
		const unused = () => Result.ok(null);
		await Promise.all(READ_NAMES.map((name) => this.read(name, 0, unused)));
	}

	/** Every read of the frame `seq`; the entities and surfaces only when the frame's size is known, as they are in its pixels. */
	async forFrame(seq: number, frameSize: FrameSize | null): Promise<FrameReadings> {
		const entitiesRead = frameSize === null ? Promise.resolve(null) : this.read("entities", seq, (raw) => parseEntities(raw, frameSize));
		const surfacesRead = frameSize === null ? Promise.resolve(null) : this.read("visibleSurfaces", seq, (raw) => parseSurfaces(raw, frameSize));

		const [heightGrid, crosshair, entities, visibleSurfaces, around, screenCues] = await Promise.all([
			this.read("heightGrid", seq, this.parseGrid),
			this.read("crosshair", seq, parseCrosshair),
			entitiesRead,
			surfacesRead,
			this.read("around", seq, parseAround),
			this.read("screenCues", seq, parseScreenCues),
		]);

		return { heightGrid, crosshair, entities, visibleSurfaces, around, screenCues };
	}

	private readonly parseGrid = (raw: JsonValue) => parseHeightGrid(raw, this.options.gridNames === true, this.options.gridAhead ?? DEFAULT_AHEAD, this.options.gridFrom ?? DEFAULT_FROM);

	/** What follows `?frame=N` for a read: the entities ask for item names on a run that wants them, the height grid asks for names on a run that wants them, then for more cells ahead than the mod gives unasked, and always for the near ground. */
	private extraQuery(name: ReadName): string {
		if (name === "entities") return this.options.itemNames === true ? "&items=1" : "";

		if (name === "around") return this.options.coordinates === true ? "&position=1" : "";

		if (name !== "heightGrid") return "";
		const ahead = this.options.gridAhead ?? DEFAULT_AHEAD;

		return `${this.options.gridNames === true ? "&names=1" : ""}${ahead > DEFAULT_AHEAD ? `&ahead=${ahead}` : ""}${this.options.gridFrom === 0 ? "&from=0" : ""}&near=1`;
	}

	/**
	 * What the mod answers for the frame `seq` at one of its read endpoints, or null: switched off, a mod without the endpoint (a 404,
	 * after which it is not asked again), none for that frame (503), an answer for another frame, or unreadable. A read is never paired
	 * with a frame it was not computed for.
	 */
	private async read<T>(name: ReadName, seq: number, parse: (raw: JsonValue) => Result<T, unknown>): Promise<T | null> {
		if (this.endpoints[name] !== "on") return null;
		const query = `?frame=${seq}${this.extraQuery(name)}`;
		const answer = await this.get(`${READ_PATH[name]}${query}`);

		if (answer.isErr()) return null;

		if (!answer.value.ok) {
			if (answer.value.status === 404) this.endpoints[name] = "absent";

			if (answer.value.status === 400) {
				this.endpoints[name] = "refused";
				this.options.onRefusedRead?.({ path: READ_PATH[name], query, status: 400 });
			}

			return null;
		}

		if (answer.value.headers.get("X-Frame-Id") !== String(seq)) return null;
		const body = jsonOf(answer.value);

		return body.isOk() ? parse(body.value).unwrapOr(null) : null;
	}
}
