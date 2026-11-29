import type { FairState, Slot } from "../../mcsdk/src/public.ts";

/**
 * A step toward a run's objective that the harness can tell was reached from what the player could see: the advancement named `title` appeared in chat
 * (`NAME has made the advancement [title]`), or, with `item`, the inventory holds that item. `needs` says what it takes, in the task's words.
 */
export type Milestone = { title: string; needs: string; item?: string };

type Held = ReadonlyMap<string, number>;

/** How many stacks a listing of items names at most, and how many inventory reads are kept to tell what a death took. */
const SHOWN_ITEMS = 16;

const KEPT_READS = 8;

const CARRIED: readonly Slot["group"][] = ["hotbar", "inventory", "armor", "offhand"];

/** What the player holds, by item: the hotbar, inventory, armor and off hand, not the crafting grid. */
export const heldIn = (inventory: readonly Slot[]): Held => {
	const counts = new Map<string, number>();

	for (const { group, item } of inventory) if (item !== undefined && CARRIED.includes(group)) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);

	return counts;
};

/** `12 oak_log, 3 cobblestone, 1 wooden_pickaxe`: the most first, at most `SHOWN_ITEMS` named. */
const listing = (held: Held): string => {
	const stacks = [...held].toSorted(([nameA, a], [nameB, b]) => b - a || nameA.localeCompare(nameB)).map(([name, count]) => `${count} ${name}`);

	return stacks.length > SHOWN_ITEMS ? [...stacks.slice(0, SHOWN_ITEMS), `${stacks.length - SHOWN_ITEMS} more`].join(", ") : stacks.join(", ");
};

const ADVANCEMENT = /^(.+?) has (?:made the advancement|completed the challenge|reached the goal) \[(.+)\]$/;

type Death = { at: string; line: string; lost: Held | null };

/**
 * What the harness knows of the run that the agent could see, which a nudge at a stop tells: the last death and what it took, what the player holds, which of the
 * task's `milestones` were reached and the next missing one. `read` hears each read of the player's state, `advancement` each server line, `died` each death.
 * A milestone counts at the player's own advancement or, in a team run, at that of any of the `team`'s players, as the team is scored (ADR-0048).
 * A death's loss is what the newest read from before it showed, less what the player holds when the death is handled; none is told with no read from before it.
 */
export const openFacts = (player: string | null, milestones: readonly Milestone[], team?: readonly string[]) => {
	const reads: { at: number; held: Held }[] = [];
	const reached = new Set<string>();
	let death: Death | null = null;

	const markItems = (held: Held): void => {
		for (const { title, item } of milestones) if (item !== undefined && held.has(item)) reached.add(title);
	};

	return {
		/** A read of the player's state, finished at `at` (ms): the inventory, unless the death screen was up. */
		read: (at: number, state: FairState): void => {
			if (state.inventory === undefined || state.screen?.kind === "death") return;
			const held = heldIn(state.inventory);

			markItems(held);
			reads.push({ at, held });

			if (reads.length > KEPT_READS) reads.shift();
		},
		advancement: (text: string): void => {
			const [, who, title] = ADVANCEMENT.exec(text) ?? [];

			if (title !== undefined && who !== undefined && (team === undefined ? player === null || who === player : team.includes(who))) reached.add(title);
		},
		died: (at: string, line: string, state: FairState | undefined): void => {
			const before = reads.findLast((read) => read.at < Date.parse(at));
			const now = state?.inventory === undefined ? null : heldIn(state.inventory);

			const lost =
				before === undefined || now === null
					? null
					: new Map([...before.held].flatMap(([name, count]): [string, number][] => (count > (now.get(name) ?? 0) ? [[name, count - (now.get(name) ?? 0)]] : [])));

			death = { at, line, lost };
		},
		/** The facts as lines; `stamp` says a time as the conversation's messages do. */
		lines: (state: FairState | undefined, stamp: (at: string) => string): string[] => {
			const held = state?.inventory === undefined ? null : heldIn(state.inventory);

			if (held !== null) markItems(held);
			const next = milestones.find(({ title }) => !reached.has(title));
			const done = milestones.flatMap(({ title }) => (reached.has(title) ? [title] : []));

			return [
				...(death === null ? [] : [`Last death at ${stamp(death.at)}: ${death.line}.${death.lost === null ? "" : death.lost.size === 0 ? " It lost nothing." : ` It lost ${listing(death.lost)}.`}`]),
				...(held === null ? [] : [`Holding now: ${held.size === 0 ? "nothing" : listing(held)}.`]),
				...(milestones.length === 0 ? [] : [`Milestones ${team === undefined ? "" : "the team "}reached: ${done.length === 0 ? "none yet" : done.join(", ")}.`]),
				...(next === undefined ? [] : [`Next: ${next.title} (${next.needs}).`]),
			];
		},
	};
};
