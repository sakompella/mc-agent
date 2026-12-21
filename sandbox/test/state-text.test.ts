import { expect, test } from "bun:test";
import { stateText } from "../../mcsdk/src/state.ts";
import type { FairState } from "../../mcsdk/src/public.ts";

const lineOf = (text: string, label: string): string => text.split("\n").find((line) => line.startsWith(label)) ?? "";

test("a full hotbar of long names keeps its ninth slot, and of chat over the line's budget the newest message is kept whole", () => {
	const newest = "the portal is two hundred blocks past the river, follow the torches on the right bank and wait at the gate";

	const state: FairState = {
		hotbar: { slots: Array.from({ length: 9 }, (_, slot) => ({ name: `light_blue_glazed_terracotta_${slot + 1}`, count: 64 })), selected: 0 },
		chat: [
			{ sender: "Wren", text: "I have the table down by the birch trees, bring logs when you come back from the hill" },
			{ sender: "Basil", text: "mining iron on the left side of the hill, there is a cave with lava below it" },
			{ sender: "Wren", text: newest },
		],
	};

	const text = stateText(state);

	expect(lineOf(text, "hotbar")).toContain("light_blue_glazed_terracotta_9 x64");
	expect(lineOf(text, "chat")).toEndWith(newest);
});
