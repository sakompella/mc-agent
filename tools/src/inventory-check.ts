import { join, resolve } from "node:path";
import { GameConnection } from "@lamo/liveeval/game";
import { round } from "@lamo/core/python-numbers";
import { readyArena, serverPlaces } from "@lamo/liveeval/world-backup";
import { Cause, Duration, Effect, Exit, FileSystem, Layer, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { Bridge } from "./bridge.ts";
import { controlSession } from "./bridge-control.ts";
import { appendJson, driver, type Driver, failed, seconds, WAIT_MS, writeJson } from "./inventory-check-driver.ts";
import { entityValue, requireCleanFixture, restoreFixture, saveFixture, type Site } from "./inventory-check-fixture.ts";
import { Rcon, rconTarget } from "./rcon.ts";
import { GameSet, Sets } from "./site.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

const TOOL = "inventory-check";

/** Every command and its reply is appended to `file`. */
export const loggedRcon = (file: string): Layer.Layer<Rcon, never, Rcon | FileSystem.FileSystem> =>
	Layer.effect(
		Rcon,
		Effect.gen(function* () {
			const inner = yield* Rcon;
			const fs = yield* FileSystem.FileSystem;

			return Rcon.of({
				command: (text) =>
					Effect.tap(inner.command(text), (reply) => Effect.flatMap(seconds, (at) => fs.writeFileString(file, `${JSON.stringify({ at, command: text, reply })}\n`, { flag: "a" })).pipe(Effect.orDie)),
			});
		}),
	);

/** Inventory, a chest and the 2x2 crafting grid, by left, right and shift clicks: stale and invalid clicks are refused, and one log becomes four planks. */
export const exercise = (driven: Driver) =>
	Effect.gen(function* () {
		const { input, waitScreen, click, frame } = driven;

		yield* input({ tap: ["inventory"] });
		yield* waitScreen("inventory", "fixture-inventory", { 36: ["oak_log", 1], 37: ["cobblestone", 8], 9: [null, 0] });
		const oldScreen = yield* frame("before-reopen");

		yield* input({ tap: ["close_screen"] });
		yield* waitScreen("world", "closed-inventory");
		yield* input({ tap: ["inventory"] });
		yield* waitScreen("inventory", "reopened-inventory");
		yield* click(36, "stale-screen", { screen: oldScreen, refused: true });
		yield* waitScreen("inventory", "stale-click-unchanged", { 36: ["oak_log", 1], 9: [null, 0] });
		yield* click(999, "invalid-slot", { refused: true });
		yield* waitScreen("inventory", "invalid-click-unchanged", { 36: ["oak_log", 1] });
		yield* click(36, "pick-log");
		yield* click(9, "place-log-main");
		yield* waitScreen("inventory", "hotbar-to-main", { 36: [null, 0], 9: ["oak_log", 1] });
		yield* click(37, "split-stone", { button: "right" });
		yield* click(10, "place-half");
		yield* waitScreen("inventory", "right-split", { 37: ["cobblestone", 4], 10: ["cobblestone", 4] });
		yield* click(10, "quick-move-half", { shift: true });
		yield* waitScreen("inventory", "shift-merge", { 37: ["cobblestone", 8], 10: [null, 0] });
		yield* input({ tap: ["close_screen"] });
		yield* waitScreen("world", "before-chest");
		yield* input({ tap: ["use"] });
		yield* waitScreen("container", "chest-open", { 0: [null, 0], 27: ["oak_log", 1] });
		yield* click(27, "pick-log-main");
		yield* click(0, "place-log-chest");
		yield* waitScreen("container", "main-to-chest", { 0: ["oak_log", 1], 27: [null, 0] });
		yield* click(0, "pick-log-chest");
		yield* click(54, "place-log-hotbar");
		yield* waitScreen("container", "chest-to-hotbar", { 0: [null, 0], 54: ["oak_log", 1] });
		yield* input({ tap: ["close_screen"] });
		yield* waitScreen("world", "before-crafting");
		yield* input({ tap: ["inventory"] });
		yield* waitScreen("inventory", "crafting-open", { 36: ["oak_log", 1], 1: [null, 0] });
		yield* click(36, "pick-crafting-log");
		yield* click(1, "place-crafting-log");
		yield* waitScreen("inventory", "recipe-preview", { 1: ["oak_log", 1], 0: ["oak_planks", 4] });
		yield* click(0, "take-planks");
		yield* click(36, "place-planks");
		yield* waitScreen("inventory", "crafted-four-planks", { 0: [null, 0], 1: [null, 0], 36: ["oak_planks", 4] });
		yield* input({ tap: ["close_screen"] });
		yield* waitScreen("world", "finished");
	});

/** What a check run says of itself, written to `summary.json` when it ends. */
export interface Summary {
	passed: boolean;
	cleanup: boolean;
	readonly model_calls: 0;
	readonly started: number;
	check_error?: string;
	cleanup_error?: string;
	error?: string;
	recovery_record?: string | null;
	seconds?: number;
}

/** Why a run stopped, as the message it would print. */
export const describe = (cause: Cause.Cause<unknown>): string => {
	if (Cause.hasInterruptsOnly(cause)) return "interrupted";
	const error = Cause.squash(cause);

	return (error instanceof Error ? error.message || error.name : String(error)) || "error";
};

export interface Options {
	readonly site: Site;
	/** Takes the arena for the scope. */
	readonly arena: ReturnType<typeof readyArena>;
	readonly summary: Summary;
	/** Recover a fixture an interrupted check left, instead of checking. */
	readonly restore: boolean;
}

/**
 * Holds the arena and the control of the bridge, then checks, or with `restore` only recovers a fixture. The fixture is restored whether the
 * check passed, failed or was interrupted; if that fails too, the cleanup's error is the one reported, and the check's is kept in the summary.
 */
export const inventoryCheck = (options: Options) =>
	Effect.scoped(
		Effect.gen(function* () {
			const { site, summary } = options;
			const fs = yield* FileSystem.FileSystem;

			yield* options.arena;

			const work = Effect.scoped(
				Effect.gen(function* () {
					const control = yield* controlSession({ wait: Duration.millis(WAIT_MS) });
					const driven = yield* driver(site.out, control);

					if (options.restore) {
						if (!(yield* fs.exists(site.places.inventoryRecord)) && (yield* fs.exists(site.places.changes))) return yield* failed("arena record is not this check's; use bun run liveeval restore");

						return yield* restoreFixture(site, driven);
					}

					yield* driven.waitScreen("world", "preflight");
					yield* requireCleanFixture(site);

					const check = Effect.gen(function* () {
						yield* saveFixture(site);
						yield* exercise(driven);
						const item = yield* entityValue(site.player, "Inventory[{Slot:0b}].id");
						const count = yield* entityValue(site.player, "Inventory[{Slot:0b}].count");
						const passed = item === '"minecraft:oak_planks"' && count === "4";

						yield* appendJson(`${site.out}/checks.jsonl`, { check: "server-crafted-four-planks", passed, item, count });

						if (!passed) return yield* failed("server did not confirm four crafted oak planks");
					});

					yield* Effect.uninterruptibleMask((interruptible) =>
						Effect.gen(function* () {
							const checked = yield* Effect.exit(interruptible(check));

							if (Exit.isFailure(checked)) summary.check_error = describe(checked.cause);
							const restored = yield* Effect.exit(restoreFixture(site, driven));

							if (Exit.isFailure(restored)) {
								summary.cleanup_error = describe(restored.cause);

								return yield* Effect.failCause(restored.cause);
							}

							yield* checked;
						}),
					);
				}),
			);

			yield* GameConnection.use(({ rcon }) => Effect.provide(work, Layer.provide(loggedRcon(`${site.out}/fixture.jsonl`), rcon)));
		}),
	);

/** Makes `site.out` and writes `summary.json` however `program` ends. A failed program is a failed check, not a failed tool. */
export const recorded = <E, R>(site: Site, program: (summary: Summary) => Effect.Effect<void, E, R>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		if (yield* fs.exists(site.out)) return yield* fail(TOOL, `${site.out} exists; the check needs a new directory`);
		yield* fs.makeDirectory(`${site.out}/frames`, { recursive: true });
		const summary: Summary = { passed: false, cleanup: false, model_calls: 0, started: yield* seconds };
		const record = site.places.inventoryRecord;

		const finish = (exit: Exit.Exit<void, E>) =>
			Effect.gen(function* () {
				const left = yield* fs.exists(record);

				if (Exit.isSuccess(exit)) summary.passed = true;
				else {
					summary.error = describe(exit.cause);
					summary.recovery_record = left ? record : null;
				}

				summary.cleanup = !left && !(yield* fs.exists(site.places.changes));
				summary.seconds = round((yield* seconds) - summary.started, 2);
				yield* writeJson(`${site.out}/summary.json`, summary);
			}).pipe(Effect.orDie);

		yield* Effect.exit(Effect.onExit(program(summary), finish));

		return summary;
	});

if (import.meta.main) {
	const command = Command.make(
		TOOL,
		{
			out: Flag.String("out").pipe(Flag.optional, Flag.withDescription("a new run directory, default logs/runs/<timestamp>-inventory")),
			runDir: Flag.String("run-dir").pipe(Flag.optional, Flag.withDescription("the same as --out")),
			bridge: Flag.String("bridge").pipe(Flag.optional, Flag.withDescription("the bridge's URL, default the set's")),
			tokenFile: Flag.String("token-file").pipe(Flag.optional, Flag.withDescription("the bridge's token file, default the set's")),
			restore: Flag.Boolean("restore").pipe(Flag.withDescription("recover a fixture left by an interrupted check")),
		},
		(flags) =>
			Effect.gen(function* () {
				const set = yield* (yield* Sets).selected;
				const target = yield* rconTarget(set, CHECKOUT);

				const bridged = new GameSet({
					...set,
					bridgeUrl: Option.getOrElse(flags.bridge, () => set.bridgeUrl),
					bridgeTokenFile: Option.match(flags.tokenFile, { onNone: () => set.bridgeTokenFile, onSome: (file) => resolve(file) }),
				});

				const stamp = new Date()
					.toISOString()
					.replace(/[-:]/g, "")
					.replace(/\.(\d{3})Z$/, "-$1000")
					.replace("T", "-");

				const out = Option.getOrElse(
					Option.orElse(flags.out, () => flags.runDir),
					() => join(CHECKOUT, "logs", "runs", `${stamp}-inventory`),
				);

				const site = { out, places: yield* serverPlaces(CHECKOUT, set), player: set.player };

				const services = Layer.mergeAll(Layer.succeed(GameConnection, GameConnection.of({ rcon: Rcon.layer(target) })), Bridge.layer(bridged).pipe(Layer.provide(FetchHttpClient.layer)));

				const summary = yield* recorded(site, (noted) =>
					inventoryCheck({ site, arena: readyArena({ root: CHECKOUT, set, places: site.places }), summary: noted, restore: flags.restore }).pipe(Effect.provide(services)),
				);

				yield* Effect.sync(() => {
					console.log(`${out}: ${summary.passed ? "PASS" : "FAIL"}`);

					if (summary.error !== undefined) console.error(summary.error);
					process.exitCode = summary.passed ? 0 : 1;
				});
			}).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env))),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
