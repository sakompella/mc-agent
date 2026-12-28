import type { JsonValue } from "@earendil-works/chord";
import { Result } from "better-result";
import type { HelperRead } from "../../../mcsdk/src/public.ts";
import { type Answer, jsonOf } from "./bridge-answer.ts";
import { parseAround } from "./around.ts";
import { parseCrosshair } from "./crosshair.ts";
import { parseEntities } from "./entities.ts";
import { type Ahead, DEFAULT_AHEAD, DEFAULT_FROM, type GridFrom, parseHeightGrid } from "./height-grid.ts";
import type { Clock } from "./clock.ts";
import type { FrameHeaders } from "./frame-headers.ts";
import type { BridgeFrame, PortError, PortResult } from "./port.ts";
import { parseScreenCues } from "./screen-cues.ts";
import { parseSurfaces } from "./surfaces.ts";

/** A read the mod answered 400, which the port then stops asking for. [query] is what followed the path. */
export type ReadRefusal = { path: string; query: string; status: number };

/** The mod's reads that come with a frame, each at its own endpoint, each switched on by its own run option. */
export const READ_NAMES = ["heightGrid", "crosshair", "entities", "visibleSurfaces", "around", "screenCues"] as const;

export type ReadName = (typeof READ_NAMES)[number];

/**
 * How long a read that is on goes without a request before a frame that does not want it asks for it all the same. The mod computes a kind of read only for 2 s after a request
 * for it (`mod/README.md`, "Height grid"), and the first ask after that has to wait for another frame.
 */
const KEEP_WARM_MS = 500;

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
	/** Ask the mod for the height grid of a frame that wants it (a run spec's `agent.reads` with `heightGrid`). Off by default: then `/height-grid` is never requested. */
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

/** The reads of one frame, each null when it was not asked for or is off, absent, refused or unreadable. */
export type FrameReadings = Pick<BridgeFrame, ReadName>;

/** The frame whose reads are asked for: its number, which the client start `boot` counts from 1, and its size when the mod gave it. */
export type ReadFrame = Pick<FrameHeaders, "boot" | "seq" | "size">;

/** The last request for one kind of read, whose answer every look at the same frame shares: a program that looks every 25 ms sees most frames several times. */
class LastAnswer<T> {
	private last: { of: string; sentAt: number; answer: Promise<T | null> } | null = null;

	/** The last answer while it is of the frame `of` and was asked for under `KEEP_WARM_MS` before `now`, else what `ask` gives. An answer of none is never shared: whoever waited for one asks for itself. */
	async share(of: string, now: number, ask: () => Promise<T | null>): Promise<T | null> {
		if (this.last?.of === of && now - this.last.sentAt < KEEP_WARM_MS) return (await this.last.answer) ?? ask();
		const answer = ask();
		this.last = { of, sentAt: now, answer };

		return answer;
	}
}

type LastAnswers = { [K in ReadName]: LastAnswer<FrameReadings[K]> };

/** The mod's reads that come with a frame: which are switched on, what each asks, and the ones the mod lacks or refused, which are not asked again. */
export class FrameReads {
	private readonly endpoints: Record<ReadName, "off" | "on" | "absent" | "refused">;
	/** When the latest request for each read that reached the client start `boot` was sent. */
	private readonly requestedAt = new Map<ReadName, number>();
	private readonly answers: LastAnswers = {
		heightGrid: new LastAnswer(),
		crosshair: new LastAnswer(),
		entities: new LastAnswer(),
		visibleSurfaces: new LastAnswer(),
		around: new LastAnswer(),
		screenCues: new LastAnswer(),
	};
	private boot: string | null = null;

	constructor(
		private readonly options: FrameReadOptions,
		private readonly get: (path: string) => Promise<Result<Answer, PortError>>,
		private readonly clock: Clock,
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

	/**
	 * Asks every read that is on once for no frame, which starts its lease on the mod, then takes frames from `next`, 50 ms apart and at most 20, until one has each of
	 * `reads` that is on.
	 */
	async warm(reads: readonly HelperRead[], next: (awaited: readonly ReadName[]) => PortResult<BridgeFrame | null>): Promise<void> {
		const unused = () => Result.ok(null);
		await Promise.all(READ_NAMES.map((name) => this.read(name, 0, unused)));

		for (let attempt = 0; attempt < 20; attempt++) {
			const awaited = READ_NAMES.filter((name) => reads.includes(name) && this.endpoints[name] === "on");

			if (awaited.length === 0) return;
			const frame = await next(awaited);

			if (frame.isErr()) return;
			const arrived = frame.value;

			if (arrived !== null && awaited.every((name) => arrived[name] !== null)) return;
			await this.clock.sleep(50);
		}
	}

	/**
	 * The `asked` reads of `frame`; the entities and surfaces only when its size is known, as they are in its pixels. A read not asked for is requested once in `KEEP_WARM_MS`
	 * too, only so that the mod goes on computing it.
	 */
	async forFrame({ boot, seq, size }: ReadFrame, asked: readonly HelperRead[]): Promise<FrameReadings> {
		if (boot !== this.boot) this.requestedAt.clear();
		this.boot = boot;

		const now = this.clock.now();
		const of = `${boot} ${seq} ${size?.width}x${size?.height}`;

		const read = async <K extends ReadName>(name: K, parse: (raw: JsonValue) => Result<NonNullable<FrameReadings[K]>, unknown>): Promise<FrameReadings[K] | null> => {
			if (this.endpoints[name] !== "on") return null;
			const wanted = asked.includes(name);

			if (!wanted && now - (this.requestedAt.get(name) ?? Number.NEGATIVE_INFINITY) < KEEP_WARM_MS) return null;
			const answer = await this.answers[name].share(of, now, () => this.read(name, seq, parse));

			return wanted ? answer : null;
		};

		const [heightGrid, crosshair, entities, visibleSurfaces, around, screenCues] = await Promise.all([
			read("heightGrid", this.parseGrid),
			read("crosshair", parseCrosshair),
			size === null ? null : read("entities", (raw) => parseEntities(raw, size)),
			size === null ? null : read("visibleSurfaces", (raw) => parseSurfaces(raw, size)),
			read("around", parseAround),
			read("screenCues", parseScreenCues),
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
		const sentAt = this.clock.now();
		this.requestedAt.set(name, sentAt);
		const answer = await this.get(`${READ_PATH[name]}${query}`);

		// A 503 is the mod's word that it has no read of this frame but computes them from now on.
		if ((answer.isErr() || (!answer.value.ok && answer.value.status !== 503)) && this.requestedAt.get(name) === sentAt) this.requestedAt.delete(name);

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
