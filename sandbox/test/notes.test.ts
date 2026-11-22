import { expect, test } from "bun:test";
import { present } from "../../mcsdk/src/present.ts";
import { type Note, notesText, openNotes } from "../src/notes.ts";

const note = (seq: number, text: string, program: string | false = "/work/code/watch.ts"): Note =>
	present({
		kind: "note",
		execution: "x-1",
		program: program === false ? undefined : program,
		text,
		seq,
		time: `2026-11-22T12:00:${String(seq).padStart(2, "0")}.000Z`,
	});

test("one note reads as before; several read as one event, each line with its time and program, after the count dropped", () => {
	expect(notesText({ notes: [note(1, "health 20 -> 14")], dropped: 0 })).toBe("Note from /work/code/watch.ts: health 20 -> 14");
	expect(notesText({ notes: [note(1, "a"), note(2, "b", false)], dropped: 3 })).toBe("Notes from programs:\n3 notes dropped\n12:00:01 /work/code/watch.ts: a\n12:00:02 x-1: b");
});

test("the notes put in during any 60 s hold at most 4000 characters: past that the oldest waiting ones are dropped, until the window moves on", () => {
	let now = 0;
	const notes = openNotes(() => now);

	for (let seq = 1; seq <= 5; seq++) notes.add(note(seq, "x".repeat(1000)));
	expect(notes.take()).toEqual({ notes: [2, 3, 4, 5].map((seq) => note(seq, "x".repeat(1000))), dropped: 1 });

	now = 59_999;
	notes.add(note(6, "late"));
	expect(notes.take()).toEqual({ notes: [], dropped: 1 });

	now = 60_000;
	notes.add(note(7, "on time"));
	expect(notes.take()).toEqual({ notes: [note(7, "on time")], dropped: 0 });
});

test("a delivery put back goes out again with the next, and its characters no longer count", () => {
	const notes = openNotes(() => 0);

	notes.add(note(1, "x".repeat(1000)));
	notes.add(note(2, "x".repeat(1000)));
	notes.add(note(3, "x".repeat(1000)));
	notes.add(note(4, "x".repeat(1000)));
	const withdrawn = notes.take();

	notes.putBack(withdrawn);
	notes.add(note(5, "y"));
	expect(notes.take()).toEqual({ notes: [2, 3, 4].map((seq) => note(seq, "x".repeat(1000))).concat(note(5, "y")), dropped: 1 });
});
