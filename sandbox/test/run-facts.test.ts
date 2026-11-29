import { expect, test } from "bun:test";
import type { FairState, Slot } from "../../mcsdk/src/public.ts";
import { heldIn, type Milestone, openFacts } from "../src/run-facts.ts";

const slots = (stacks: Record<string, number>, group: Slot["group"] = "inventory"): Slot[] => Object.entries(stacks).map(([name, count], index) => ({ group, index, item: { name, count } }));

const state = (inventory?: Slot[], screen: "game" | "death" = "game"): FairState =>
	inventory === undefined ? { screen: { kind: screen }, chat: [] } : { screen: { kind: screen }, inventory, chat: [] };

const stamp = (at: string): string => `T${at.slice(11, 19)}`;

const MILESTONES: Milestone[] = [
	{ title: "Stone Age", needs: "mine stone with a pickaxe" },
	{ title: "Acquire Hardware", needs: "smelt an iron ingot" },
	{ title: "an iron sword", needs: "craft it from 2 iron ingots and a stick", item: "iron_sword" },
];

test("what the player holds counts the hotbar, inventory, armor and off hand, and not the crafting grid", () => {
	const held = heldIn([...slots({ oak_log: 3 }), ...slots({ oak_log: 2, torch: 1 }, "hotbar"), ...slots({ iron_helmet: 1 }, "armor"), ...slots({ stick: 4 }, "crafting")]);

	expect(Object.fromEntries(held)).toEqual({ oak_log: 5, torch: 1, iron_helmet: 1 });
});

test("with no milestones and no death, the facts are what the player holds, the most first, and nothing about milestones", () => {
	const facts = openFacts("lamo", []);

	expect(facts.lines(state(slots({ cobblestone: 3, oak_log: 12 })), stamp)).toEqual(["Holding now: 12 oak_log, 3 cobblestone."]);
	expect(facts.lines(state([]), stamp)).toEqual(["Holding now: nothing."]);
	expect(facts.lines(undefined, stamp)).toEqual([]);
});

test("a listing of more than 16 stacks names 16 and counts the rest", () => {
	const many = Object.fromEntries(Array.from({ length: 20 }, (_, n) => [`item_${String(n).padStart(2, "0")}`, 1]));

	expect(openFacts(null, []).lines(state(slots(many)), stamp)[0]).toEndWith("item_15, 4 more.");
});

test("a milestone is reached by the player's own advancement line in chat, whatever other players make, and the next one is the first not reached", () => {
	const facts = openFacts("lamo", MILESTONES);

	expect(facts.lines(undefined, stamp)).toEqual(["Milestones reached: none yet.", "Next: Stone Age (mine stone with a pickaxe)."]);
	facts.advancement("other has made the advancement [Stone Age]");
	facts.advancement("lamo has made the advancement [Stone Age]");
	facts.advancement("lamo has completed the challenge [Acquire Hardware]");
	expect(facts.lines(undefined, stamp)).toEqual(["Milestones reached: Stone Age, Acquire Hardware.", "Next: an iron sword (craft it from 2 iron ingots and a stick)."]);
	facts.advancement("lamo has made the advancement [Something Else]");
	expect(facts.lines(undefined, stamp)).toHaveLength(2);
});

test("in a team run a milestone is reached by the advancement of any of the team's players, as the team is scored, and not by someone outside the team", () => {
	const facts = openFacts("lamo", MILESTONES, ["lamo", "Basil"]);

	facts.advancement("Stranger has made the advancement [Stone Age]");
	expect(facts.lines(undefined, stamp)).toEqual(["Milestones the team reached: none yet.", "Next: Stone Age (mine stone with a pickaxe)."]);
	facts.advancement("Basil has made the advancement [Stone Age]");
	expect(facts.lines(undefined, stamp)).toEqual(["Milestones the team reached: Stone Age.", "Next: Acquire Hardware (smelt an iron ingot)."]);
});

test("an item milestone is reached once the inventory holds the item, and stays reached after it is lost; with all reached there is no next", () => {
	const facts = openFacts("lamo", MILESTONES);

	facts.advancement("lamo has made the advancement [Stone Age]");
	facts.advancement("lamo has made the advancement [Acquire Hardware]");
	expect(facts.lines(state(slots({ iron_sword: 1 })), stamp)).toEqual(["Holding now: 1 iron_sword.", "Milestones reached: Stone Age, Acquire Hardware, an iron sword."]);
	expect(facts.lines(state([]), stamp)).toContain("Milestones reached: Stone Age, Acquire Hardware, an iron sword.");
});

test("a death tells its time, its line and what the newest read from before it showed that the player no longer holds", () => {
	const facts = openFacts("lamo", []);
	const at = Date.parse("2026-11-22T17:36:08.000Z");

	facts.read(at - 5000, state(slots({ oak_log: 12, cobblestone: 3 })));
	facts.read(at - 100, state(slots({ oak_log: 12, cobblestone: 3, stick: 2 })));
	facts.read(at + 100, state(slots({ cobblestone: 1 })));
	facts.died("2026-11-22T17:36:08.000Z", "lamo drowned", state(slots({ cobblestone: 1 })));

	expect(facts.lines(state(slots({ cobblestone: 1 })), stamp)).toEqual(["Last death at T17:36:08: lamo drowned. It lost 12 oak_log, 2 cobblestone, 2 stick.", "Holding now: 1 cobblestone."]);
});

test("a death with nothing lost says so, one with no read from before it says nothing of the loss, and a read of the death screen is not kept", () => {
	const kept = openFacts("lamo", []);
	const at = Date.parse("2026-11-22T17:36:08.000Z");

	kept.read(at - 100, state(slots({ oak_log: 2 })));
	kept.died("2026-11-22T17:36:08.000Z", "lamo fell", state(slots({ oak_log: 2 })));
	expect(kept.lines(undefined, stamp)).toEqual(["Last death at T17:36:08: lamo fell. It lost nothing."]);

	const unread = openFacts("lamo", []);

	unread.read(at - 100, state(slots({ oak_log: 2 }), "death"));
	unread.died("2026-11-22T17:36:08.000Z", "lamo fell", state([]));
	expect(unread.lines(undefined, stamp)).toEqual(["Last death at T17:36:08: lamo fell."]);
});
