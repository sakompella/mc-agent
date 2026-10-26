import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { join, quote } from "../src/shell.ts";

const READ_BACK = 'eval "set -- $1"; for word in "$@"; do printf "%s\\0" "$word"; done';

test("a command line made by join is read back by sh as the words it was made from", () => {
	hegel.test((tc) => {
		const words = tc.draw(gs.arrays(gs.text({ maxSize: 12, alphabet: "ab 'z\"$`\\;*&~é-=:/." }), { maxSize: 5 }));
		const done = Bun.spawnSync(["sh", "-c", READ_BACK, "_", join(words)]);

		expect(done.stdout.toString().split("\0").slice(0, -1)).toEqual([...words]);
	});
});

test("plain words stay bare and the empty word is two quotes", () => {
	expect(join(["java", "-Xmx2560M", "/a/b-c.jar", ""])).toBe("java -Xmx2560M /a/b-c.jar ''");
	expect(quote("it's")).toBe(`'it'"'"'s'`);
});
