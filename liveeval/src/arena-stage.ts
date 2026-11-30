import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import { Effect } from "effect";
import type { Step } from "./cleanup-steps.ts";
import type { Contestant } from "./contestant.ts";
import { milestones, VERIFIER } from "./early-game.ts";
import { type Kill, plan as planOf } from "./interventions.ts";
import { reach, type ReachTask, verifierOf } from "./reach.ts";
import { taskVersion } from "./run-record.ts";
import { commands, digest as sceneDigest, FAMILY_REVISION, type Scene } from "./scene.ts";
import { preparePlayer, runIdOf, SETTLE, type Site, type Stage } from "./stage.ts";
import type { Task } from "./tasks.ts";
import { PARK_POSE, REGION, restoreRespawn, restoreWorld, saveWorld, setRespawn, SPAWN_POSE, WORLD_SETTINGS } from "./world-backup.ts";

const send = (command: string): Effect.Effect<string, RconUnavailable, Rcon> => Rcon.use((rcon) => rcon.command(command));

const sendAll = (texts: ReadonlyArray<string>) => Effect.forEach(texts, send, { discard: true });

/** A scene family's task: build the scene in the arena, which is saved and cloned back. */
export const arenaStage = (site: Site, scene: Scene, task: Task | ReachTask, contestant: Contestant, options: { readonly seconds?: number; readonly kill?: Kill; readonly runId?: string }) =>
	Effect.gen(function* () {
		const seconds = options.seconds ?? task.seconds;
		const scenario = `${scene.family}-${scene.seed}`;
		const digestOf = sceneDigest(scene);
		const main = site.set.player;
		const scoring = "stallS" in task ? reach(scene, task) : milestones(task);

		return {
			name: task.name,
			objective: task.objective,
			seconds,
			runId: options.runId ?? runIdOf(`${yield* site.stamp}-${scenario}-${task.name}-${contestant.label}`),
			task: {
				id: `${scenario}/${task.name}`,
				name: task.name,
				scenario,
				family: scene.family,
				seed: scene.seed,
				scene_digest: digestOf,
				objective: task.objective,
				cap_s: seconds,
				version: taskVersion(digestOf, task.objective, seconds, FAMILY_REVISION[scene.family]),
			},
			verifier: "stallS" in task ? verifierOf(task) : VERIFIER,
			restoration: { method: "region-clone", region: REGION, world_settings: WORLD_SETTINGS },
			scoring,
			region: REGION,
			plan: planOf(options.kill),
			bots: [],
			frozenMark: site.places.changes,
			setUp: () => saveWorld(site.places, main, REGION, true),
			build: (player) =>
				Effect.gen(function* () {
					if (player !== main) yield* send(`tp ${main} ${PARK_POSE}`);
					yield* preparePlayer(player);
					yield* sendAll(commands(scene));
					const pose = scene.start;

					yield* send(`tp ${player} ${pose.x} ${pose.y} ${pose.z} ${pose.yaw} ${pose.pitch}`);
					yield* setRespawn(site.places, main, pose, player);
				}),
			putBack: (player) => [
				...[...new Set([player, main])].map((each): Step<Rcon> => [`return ${each}`, send(`tp ${each} ${SPAWN_POSE}`)]),
				[`clear ${player}`, send(`clear ${player}`)],
				["arena", restoreWorld(site.places, main)],
				["restore respawn", restoreRespawn(site.places, main, player, player !== main)],
				...[...WORLD_SETTINGS, "scoreboard objectives remove deaths"].map((command): Step<Rcon> => [command, send(command)]),
			],
			settle: SETTLE.arena,
			started: Effect.void,
		} satisfies Stage;
	});
