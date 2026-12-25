import { expect, test } from "bun:test";
import { Result } from "better-result";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attackDrive } from "../../mcsdk/src/attack.ts";
import { type CountedCrosshair, takeTargetChanges } from "../../mcsdk/src/crosshair-target.ts";
import { mineStep } from "../../mcsdk/src/mining.ts";
import { heldStep, type StepKit } from "../../mcsdk/src/steps.ts";
import type { Applied, Core, Crosshair, Held, HelperRead, Observation, Outcome } from "../../mcsdk/src/public.ts";
import { connect } from "../../mcsdk/src/client.ts";

const FRAME: Observation = {
	frame: "1:1",
	width: 854,
	height: 480,
	capturedAt: "2026-12-20T00:00:00Z",
	screen: { id: 1, kind: "game" },
	hud: { health: 20, hunger: 20, armor: 0, xpLevel: 0 },
	slots: [],
};

/** A player the fake moves: the keys held now, every hold, click and stop it was sent, the reads of every poll, and how many full observes it answered. */
type Played = { held: boolean; holds: number; clicks: number[]; stops: number[]; polls: HelperRead[][]; observes: number };

/** A kit over the fake core, and what the fake was sent. */
type Fake = { kit: StepKit; played: Played };

/** A kit over a fake core whose holds last until their duration or a stop, and whose polls answer `seen` for the poll's number. */
const fakeKit = (seen: (poll: number) => Observation = () => FRAME): Fake => {
	const played: Played = { held: false, holds: 0, clicks: [], stops: [], polls: [], observes: 0 };
	let release = (): void => undefined;
	let command = 0;
	const applied = () => ({ command: `c${++command}`, appliedAt: performance.now() });

	const hold = async (durationMs: number): Promise<Outcome<Held>> => {
		played.held = true;
		played.holds++;

		const stopped = await new Promise<boolean>((done) => {
			const timer = setTimeout(() => done(false), durationMs);

			release = () => {
				clearTimeout(timer);
				done(true);
			};
		});

		played.held = false;

		return Result.ok({ ...applied(), ended: stopped ? "stopped" : "duration", settled: Promise.resolve(Result.ok({})) });
	};

	const click = async (): Promise<Outcome<Applied>> => {
		played.clicks.push(performance.now());

		return Result.ok(applied());
	};

	const core: Core = {
		...connect(join(tmpdir(), "held-step-no-broker.sock")).core,
		move: ({ durationMs }) => hold(durationMs),
		// SAFETY: a held button answers Held and a click Applied, the types interact gives each input.
		interact: (input) => ("hold" in input ? hold(input.durationMs) : click()) as never,
		stop: async () => {
			played.stops.push(performance.now());
			release();

			return Result.ok(applied());
		},
	};

	const observe = async (): Promise<Outcome<Observation>> => {
		played.observes++;

		return Result.ok(seen(played.polls.length));
	};

	const poll = async (reads: readonly HelperRead[]): Promise<Outcome<Observation>> => {
		played.polls.push([...reads]);

		return Result.ok(seen(played.polls.length));
	};

	return { kit: { core, observe, poll, has: () => true }, played };
};

test("an until that throws on its second call stops the walk at once, and the step rejects with its error once the keys are up", async () => {
	const { kit, played } = fakeKit();
	let calls = 0;

	const until = () => {
		if (++calls === 2) throw new Error("bad until");

		return false;
	};

	const started = performance.now();
	const step = heldStep(kit, FRAME, { keys: { forward: 1, strafe: 0 }, walks: true }, { until, maxMs: 60_000 });

	step.catch(() => undefined);
	await Bun.sleep(300);
	expect(played.held).toBe(false);
	expect(played.holds).toBe(1);
	expect(played.stops[0] ?? Number.POSITIVE_INFINITY).toBeLessThan(started + 250);
	await expect(step).rejects.toThrow("bad until");
});

test("a held step's polls read only what its guards and until need: the height grid for a guarded walk, nothing for a held button, everything for a caller's until", async () => {
	const polled = async (drive: Parameters<typeof heldStep>[2], options: Partial<Parameters<typeof heldStep>[3]>): Promise<HelperRead[][]> => {
		const { kit, played } = fakeKit();

		(await heldStep(kit, FRAME, drive, { maxMs: 120, ...options })).unwrap("step");

		return played.polls;
	};

	const walk = { keys: { forward: 1, strafe: 0 }, walks: true } as const;

	expect(new Set((await polled(walk, {})).map((reads) => reads.join()))).toEqual(new Set(["heightGrid"]));
	expect(new Set((await polled(walk, { guards: { water: false, lava: false, drop: false } })).map((reads) => reads.join()))).toEqual(new Set([""]));
	expect(new Set((await polled({ button: "use" }, {})).map((reads) => reads.join()))).toEqual(new Set([""]));
	expect((await polled({ button: "use" }, { until: () => false }))[0]).toContain("around");
	expect((await polled({ button: "use" }, { until: () => false, needs: ["crosshair"] }))[0]).toEqual(["crosshair"]);
});

test("a guarded walk says so when a look on its way had no near ground, and one whose guards need none or whose run has no height grid says nothing", async () => {
	const level = { ground: "0" };
	const near = { here: level, forward: [level, level, level], back: [level, level, level], left: [level, level, level], right: [level, level, level] };
	const shown: Observation = { ...FRAME, heightGrid: { turn: "grid lined up with your view", rows: [], near } };

	const unguarded = async (seen: (poll: number) => Observation, guards = {}, has = true): Promise<boolean | undefined> => {
		const { kit } = fakeKit(seen);
		const walked = (await heldStep({ ...kit, has: () => has }, FRAME, { keys: { forward: 1, strafe: 0 }, walks: true }, { maxMs: 300, guards })).unwrap("walk");

		return (await walked.after).unwrap("after").unguarded;
	};

	expect(await unguarded(() => shown)).toBe(false);
	expect(await unguarded((poll) => (poll === 2 ? FRAME : shown))).toBe(true);
	expect(await unguarded(() => FRAME, { water: false, lava: false, drop: false })).toBe(false);
	expect(await unguarded(() => FRAME, {}, false)).toBe(false);
});

test("neither the burns nor a jump end a walk out of lava, and a hit after it does", async () => {
	const dry = { ground: "0" };
	const lava = { ground: "0", fluid: "lava" };

	const shown = (here: typeof dry, health: number): Observation => {
		const near = { here, forward: [dry, dry, dry], back: [dry, dry, dry], left: [dry, dry, dry], right: [dry, dry, dry] };

		return { ...FRAME, hud: { health, hunger: 20, armor: 0, xpLevel: 0 }, heightGrid: { turn: "grid lined up with your view", rows: [], near } };
	};

	const jumping = { ground: "-1", fluid: "lava" };
	const { kit, played } = fakeKit((poll) => (poll < 4 ? shown(poll === 2 ? jumping : lava, 20 - 2 * poll) : shown(dry, poll < 6 ? 14 : 10)));
	const walked = (await heldStep(kit, shown(lava, 20), { keys: { forward: 1, strafe: 0 }, walks: true }, { maxMs: 2000 })).unwrap("walk");

	expect((await walked.after).unwrap("after").endedBy).toBe("damage");
	expect(played.polls.length).toBe(6);
});

test("a walk out of lava whose looks read no near ground still ends when it is hurt", async () => {
	const seen = (health: number): Observation => ({ ...FRAME, hud: { health, hunger: 20, armor: 0, xpLevel: 0 } });
	const dry = { ground: "0" };
	const near = { here: { ground: "0", fluid: "lava" }, forward: [dry, dry, dry], back: [dry, dry, dry], left: [dry, dry, dry], right: [dry, dry, dry] };
	const { kit } = fakeKit((poll) => seen(poll < 3 ? 20 : 15));
	const inLava = { ...seen(20), heightGrid: { turn: "grid lined up with your view", rows: [], near } };
	const walked = (await heldStep(kit, inLava, { keys: { forward: 1, strafe: 0 }, walks: true }, { maxMs: 1000, guards: { lava: false, water: false, drop: false } })).unwrap("walk");

	expect((await walked.after).unwrap("after").endedBy).toBe("damage");
});

test("mine ends at the first block it breaks, though the next block behind it has the same name", async () => {
	const stone = (blocks: number): Crosshair => ({ kind: "target", name: "stone", blocks, inReach: true });
	const { kit, played } = fakeKit((poll) => ({ ...FRAME, crosshair: stone(poll < 4 ? 1 : 2) }));
	const mined = (await mineStep(kit, { maxMs: 5000, pickupMs: 0 })).unwrap("mine");
	const after = (await mined.after).unwrap("after");

	expect(after.endedBy).toBe("until");
	expect(played.holds).toBe(1);
	expect(played.stops).toHaveLength(1);
});

test("mine ends at the first block it breaks, though the next one has the same name at the same whole distance, where the client counts the blocks the crosshair was on", async () => {
	const { kit, played } = fakeKit((poll) => {
		const crosshair: CountedCrosshair = { kind: "target", name: "stone", blocks: 3, inReach: true, targetChanges: poll < 4 ? 7 : 8 };

		takeTargetChanges({ crosshair });

		return { ...FRAME, crosshair };
	});

	const mined = (await mineStep(kit, { maxMs: 5000, pickupMs: 0 })).unwrap("mine");
	const after = (await mined.after).unwrap("after");

	expect(after.endedBy).toBe("until");
	expect(played.polls).toHaveLength(4);
	expect(after.changed.crosshair).toBeUndefined();
});

test("mine's pickup wait polls only the reads that show dropped items, and observes once for the frame it ends on", async () => {
	const stone = (blocks: number): Crosshair => ({ kind: "target", name: "stone", blocks, inReach: true });
	const cobblestone = [{ group: "inventory", index: 0, item: { name: "cobblestone", count: 1 } }] as const;
	const { kit, played } = fakeKit((poll) => ({ ...FRAME, crosshair: stone(poll < 4 ? 1 : 2), inventory: poll < 7 ? [] : [...cobblestone] }));
	const mined = (await mineStep(kit, { maxMs: 5000, pickupMs: 1000 })).unwrap("mine");
	const after = (await mined.after).unwrap("after");

	expect(after.changed.inventory).toHaveLength(1);
	expect(played.polls.slice(4)).toEqual([
		["entities", "itemNames"],
		["entities", "itemNames"],
		["entities", "itemNames"],
	]);
	expect(played.observes).toBe(3);
});

test("hold attack on a mob in the crosshair clicks at the held item's cooldown instead of holding, ends within a poll of its until, and on a block holds", async () => {
	const zombie: Observation = {
		...FRAME,
		crosshair: { kind: "target", name: "zombie", blocks: 2, inReach: true },
		entities: [{ kind: "zombie", box: { left: 400, top: 200, right: 460, bottom: 330 } }],
	};

	const { kit, played } = fakeKit(() => zombie);

	(await heldStep(kit, zombie, attackDrive(zombie), { maxMs: 1000 })).unwrap("fight");
	expect(played.holds).toBe(0);
	expect(played.clicks.length).toBeGreaterThanOrEqual(3);
	expect(played.clicks.length).toBeLessThanOrEqual(4);
	expect(played.clicks.slice(1).every((at, i) => at - (played.clicks[i] ?? 0) >= 250)).toBe(true);

	const armed: Observation = { ...zombie, hotbar: { slots: [{ name: "iron_sword", count: 1 }, null, null, null, null, null, null, null, null], selected: 0 } };
	const fighting = fakeKit(() => armed);
	const started = performance.now();

	(await heldStep(fighting.kit, armed, attackDrive(armed), { maxMs: 5000, until: () => true })).unwrap("ended fight");
	expect(performance.now() - started).toBeLessThan(300);
	expect(fighting.played.clicks).toHaveLength(1);
	expect(fighting.played.stops).toHaveLength(0);

	const log: Observation = { ...FRAME, crosshair: { kind: "target", name: "oak_log", blocks: 2, inReach: true }, entities: [] };

	expect(attackDrive(log)).toEqual({ button: "attack" });
});
